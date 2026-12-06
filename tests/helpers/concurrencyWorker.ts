/**
 * Phase 4.1 A4 — one OS process of the two-process concurrency test
 * (tests/phase4-1-multiprocess.test.ts). Connects to the shared replica set, waits for "go" on
 * stdin so both processes start together, races the same operations as the other process, and
 * prints one JSON line with its outcomes. Synthetic fixture actors only.
 *
 * argv: <uri> <dbName> <proposalId> <proposalRevision> <caseId> <denialsPerTenant> <caseTargetStatus>
 */
import { runWithContext, SYSTEM_ACTOR } from '../../server/context/requestContext.ts';
import { createMongoDatabase } from '../../server/persistence/mongo/repositories.ts';
import { createServices } from '../../server/services/index.ts';
import { MockBankConnector } from '../../server/connectors/mockBankConnector.ts';
import { DEMO_ACTORS, fixtureContextFor } from '../../server/store.ts';
import type { ActorContext } from '../../src/domain/types.ts';

const [uri, dbName, proposalId, revision, caseId, denialsArg, caseTarget] = process.argv.slice(2);
const denials = Number(denialsArg);

const as = <T,>(actor: ActorContext, fn: () => Promise<T>) => runWithContext(fixtureContextFor(actor), async () => await fn());
const codeOf = (e: unknown) => (e as { code?: string })?.code ?? String((e as Error)?.message ?? e);

let stage = 'connect';
// Watchdog: a stuck worker reports where it stopped instead of hanging the test run.
const watchdog = setTimeout(() => {
  process.stdout.write(`${JSON.stringify({ pid: process.pid, fatal: `watchdog: stuck at stage ${stage}` })}
`);
  process.exit(2);
}, 90_000);

async function main() {
  const db = await createMongoDatabase({ uri, dbName, serverSelectionTimeoutMS: 15_000 });
  const s = createServices({
    bootstrapActor: SYSTEM_ACTOR,
    database: db,
    connector: new MockBankConnector(),
    dispatcher: { autoDispatch: false, backoffMs: () => 0 },
  });
  await s.ready;
  process.stdout.write('ready\n');
  await new Promise<void>((resolve) => process.stdin.once('data', () => resolve()));

  const asha = DEMO_ACTORS['actor-asha'];
  const vikram = DEMO_ACTORS['actor-vikram'];
  const northstar = DEMO_ACTORS['actor-northstar'];
  const tally = (m: Record<string, number>, k: string) => (m[k] = (m[k] ?? 0) + 1);

  // 1) Audit chain: denial audits on two tenant chains, 3 in flight per process.
  const denialOutcomes: Record<string, number> = {};
  const jobs: Array<() => Promise<void>> = [];
  for (let i = 0; i < denials; i++) {
    jobs.push(async () => {
      try {
        await as(asha, () => s.access.assertTenantAccess('tenant-orbis-demo'));
        tally(denialOutcomes, 'UNEXPECTED_ALLOW');
      } catch (e) {
        tally(denialOutcomes, codeOf(e));
      }
    });
    jobs.push(async () => {
      try {
        await as(northstar, () => s.access.assertTenantAccess('tenant-velora-demo'));
        tally(denialOutcomes, 'UNEXPECTED_ALLOW');
      } catch (e) {
        tally(denialOutcomes, codeOf(e));
      }
    });
  }
  const queue = [...jobs];
  await Promise.all(
    Array.from({ length: 3 }, async () => {
      for (let job = queue.shift(); job; job = queue.shift()) await job();
    })
  );

  // 2) Optimistic concurrency: both processes approve the same proposal at the same revision,
  //    and each moves the same case to its own target status.
  stage = 'race';
  const [approve, caseMove] = await Promise.all([
    as(vikram, () => s.actions.approve(proposalId, Number(revision))).then(
      (p) => ({ ok: true, revision: p.revision }),
      (e) => ({ ok: false, code: codeOf(e) })
    ),
    as(asha, () => s.cases.transitionCaseStatus(caseId, caseTarget as 'ESCALATED')).then(
      () => ({ ok: true }),
      (e) => ({ ok: false, code: codeOf(e) })
    ),
  ]);

  stage = 'shutdown';
  await s.shutdown();
  await db.close();
  clearTimeout(watchdog);
  process.stdout.write(`${JSON.stringify({ pid: process.pid, denialOutcomes, approve, caseMove })}\n`);
}

main().catch((err) => {
  process.stdout.write(`${JSON.stringify({ pid: process.pid, fatal: String(err?.stack ?? err) })}\n`);
  process.exit(1);
}).then(() => process.exit(0));
