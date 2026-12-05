/**
 * StressService: the bounded, checkpointed 1,000,000-event replay (was AlphaVyzeStore
 * startStressRun / resumeStressRun / runStressLoop). Each 85 ms tick is a system transaction that
 * advances the checkpoint and the idempotent hold-key set together.
 */
import { DomainConflictError } from '../../src/domain/stateMachines.ts';
import { processDeterministicStressChunk } from '../../src/domain/scenarioKit.ts';
import type { ActorContext, StressRunCheckpoint } from '../../src/domain/types.ts';
import { currentActor, withSystemContext } from '../context/requestContext.ts';
import type { AccessService } from './accessService.ts';
import { SCENARIO_OWNER_TENANT } from './scenarioService.ts';
import { audit, emit, nowIso, type ServiceDeps } from './support.ts';

export class StressService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(
    private readonly deps: ServiceDeps,
    private readonly access: AccessService
  ) {}

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async start(simulateCrashAtHalfway = true): Promise<StressRunCheckpoint> {
    const actor = currentActor();
    if (actor.role === 'AUDITOR') {
      throw new DomainConflictError('AUDITOR_READ_ONLY', 'Auditor role cannot launch stress runs.', 403);
    }
    await this.access.assertScenarioControl(SCENARIO_OWNER_TENANT, 'STRESS-1M');
    this.stop();
    const runId = `STRESS-${Date.now().toString(36).toUpperCase()}`;
    const startMs = Date.now();
    const checkpoint: StressRunCheckpoint = {
      runId,
      status: 'RUNNING',
      totalTargetEvents: 1_000_000,
      processedEvents: 0,
      lastCheckpointChunk: 0,
      totalChunks: 100,
      flaggedCount: 0,
      uniqueHoldsProposed: 0,
      duplicateHoldsPrevented: 0,
      geminiCallsMade: 0,
      eventsPerSec: 0,
      totalVolumePaise: '0',
      startedAt: new Date(startMs).toISOString(),
      crashSimulatedAtChunk: simulateCrashAtHalfway ? 50 : undefined,
    };
    await withSystemContext('stress-start', () =>
      this.deps.uow.run(async () => {
        await this.deps.repos.stress.save({ checkpoint, holdKeys: [] });
        await audit(this.deps, {
          actor,
          eventType: 'STRESS_RUN_STARTED',
          entityType: 'STRESS_RUN',
          entityId: runId,
          summary: `Started 1,000,000-event bounded checkpointed stress replay (simulateCrashAtChunk=${simulateCrashAtHalfway ? 50 : 'none'}, 0 Gemini calls).`,
          tenantId: actor.tenantId,
        });
      })
    );
    this.runLoop(actor, startMs);
    return { ...checkpoint };
  }

  async resume(): Promise<StressRunCheckpoint> {
    const actor = currentActor();
    await this.access.assertScenarioControl(SCENARIO_OWNER_TENANT, 'STRESS-1M');
    const resumed = await withSystemContext('stress-resume', () =>
      this.deps.uow.run(async () => {
        const state = await this.deps.repos.stress.get();
        if (state.checkpoint.status !== 'CRASHED_SIMULATED') {
          throw new DomainConflictError(
            'STRESS_RUN_NOT_CRASHED',
            `Stress run is currently ${state.checkpoint.status} and cannot be resumed.`,
            409
          );
        }
        // Rewind 1 chunk on resume to prove idempotent replay prevents duplicate holds.
        const rewindChunk = Math.max(0, state.checkpoint.lastCheckpointChunk - 1);
        const checkpoint: StressRunCheckpoint = {
          ...state.checkpoint,
          lastCheckpointChunk: rewindChunk,
          processedEvents: rewindChunk * 10_000,
          status: 'RESUMING',
          crashSimulatedAtChunk: undefined,
        };
        await this.deps.repos.stress.save({ ...state, checkpoint });
        await audit(this.deps, {
          actor,
          eventType: 'STRESS_RUN_RESUMED',
          entityType: 'STRESS_RUN',
          entityId: checkpoint.runId,
          summary: `Resumed stress run ${checkpoint.runId} from checkpoint chunk ${rewindChunk} (replaying overlap chunk to verify idempotent hold deduplication).`,
          tenantId: actor.tenantId,
        });
        return checkpoint;
      })
    );
    this.runLoop(actor, Date.now());
    return { ...resumed };
  }

  private runLoop(actor: ActorContext, startMs: number): void {
    this.stop();
    this.timer = setInterval(() => {
      if (this.ticking) return;
      this.ticking = true;
      void withSystemContext('stress-worker', () => this.tick(actor, startMs))
        .catch((err) => {
          console.error('[stress] tick failed:', err);
          this.stop();
        })
        .finally(() => {
          this.ticking = false;
        });
    }, 85);
    this.timer.unref?.();
  }

  private async tick(actor: ActorContext, startMs: number): Promise<void> {
    const { repos, uow } = this.deps;
    await uow.run(async () => {
      const state = await repos.stress.get();
      const cp = { ...state.checkpoint };
      const nextChunk = cp.lastCheckpointChunk + 1;
      if (nextChunk > cp.totalChunks) {
        this.stop();
        cp.status = 'COMPLETED';
        cp.completedAt = nowIso();
        await repos.stress.save({ ...state, checkpoint: cp });
        await audit(this.deps, {
          actor,
          eventType: 'STRESS_RUN_COMPLETED',
          entityType: 'STRESS_RUN',
          entityId: cp.runId,
          summary: `Completed 1,000,000 events: ${cp.uniqueHoldsProposed} unique holds, ${cp.duplicateHoldsPrevented} duplicate holds prevented on crash replay, 0 Gemini calls.`,
          tenantId: actor.tenantId,
        });
        emit(this.deps, 'stress:update', cp);
        return;
      }

      const holdKeys = new Set(state.holdKeys);
      const out = processDeterministicStressChunk(nextChunk, 10_000, holdKeys);
      cp.lastCheckpointChunk = nextChunk;
      cp.processedEvents = nextChunk * 10_000;
      cp.flaggedCount += out.newHoldKeys.length;
      cp.uniqueHoldsProposed = holdKeys.size;
      cp.duplicateHoldsPrevented += out.duplicateHoldKeysSkipped;
      cp.totalVolumePaise = (BigInt(cp.totalVolumePaise) + out.volumePaise).toString();
      const elapsedSec = Math.max(0.05, (Date.now() - startMs) / 1000);
      cp.eventsPerSec = Math.round(cp.processedEvents / elapsedSec);
      cp.status = 'RUNNING';

      // Keep the UI tape bounded (~250 rows) while streaming sampled chunk summaries.
      const txs = await repos.transactions.listAll();
      if (txs.length > 248) await repos.transactions.delete(txs[0].id);
      await repos.transactions.delete(out.sampledRecentTx.id); // replayed chunk: move, never duplicate
      await repos.transactions.insert(out.sampledRecentTx);

      if (cp.crashSimulatedAtChunk && nextChunk === cp.crashSimulatedAtChunk) {
        this.stop();
        cp.status = 'CRASHED_SIMULATED';
        await audit(this.deps, {
          actor,
          eventType: 'STRESS_RUN_CRASH_SIMULATED',
          entityType: 'STRESS_RUN',
          entityId: cp.runId,
          summary: `Simulated worker crash at checkpoint chunk ${nextChunk} (500,000 events). Ready for idempotent resume.`,
          tenantId: actor.tenantId,
        });
      }
      await repos.stress.save({ checkpoint: cp, holdKeys: [...holdKeys] });
      const prior = await repos.replayCheckpoints.get(`${cp.runId}:${nextChunk}`);
      await repos.replayCheckpoints.upsert({
        id: `${cp.runId}:${nextChunk}`,
        tenantId: actor.tenantId,
        runId: cp.runId,
        chunk: nextChunk,
        processedEvents: cp.processedEvents,
        flaggedCount: cp.flaggedCount,
        uniqueHoldsProposed: cp.uniqueHoldsProposed,
        duplicateHoldsPrevented: cp.duplicateHoldsPrevented,
        totalVolumePaise: cp.totalVolumePaise,
        replayed: prior !== null,
        recordedAt: nowIso(),
      });
      emit(this.deps, 'stress:update', cp);
    });
  }
}
