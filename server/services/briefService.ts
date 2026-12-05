/**
 * BriefService (was AlphaVyzeStore.refreshShiftBrief). Briefs are stored per tenant and never
 * shown to another tenant.
 */
import type { WorkspaceSnapshot } from '../../src/domain/types.ts';
import { formatINR } from '../../src/domain/types.ts';
import { currentActor } from '../context/requestContext.ts';
import { generateShiftBrief } from '../geminiService.ts';
import type { ReadModelService } from './readModelService.ts';
import { nowIso, type ServiceDeps } from './support.ts';

export class BriefService {
  constructor(
    private readonly deps: ServiceDeps,
    private readonly readModel: ReadModelService
  ) {}

  async refresh(language: 'en' | 'ta'): Promise<WorkspaceSnapshot['shiftBrief']> {
    const { repos } = this.deps;
    const actor = currentActor();
    const visibleCases = await this.readModel.visibleCases();
    const primary = visibleCases[0];
    const workspace = await repos.workspace.get();
    const policy = await repos.policies.get(actor.tenantId);
    const res = await generateShiftBrief({
      language,
      financialCount: workspace.financialTransactionCount,
      auxCount: (await repos.auxEvents.listReadable()).length,
      openAlerts: (await this.readModel.visibleAlerts()).length,
      activeCaseCode: primary?.displayCode,
      exposureFormatted: primary ? formatINR(primary.totalObservedExposure) : '₹0.00',
      executedHolds: (await this.readModel.getSnapshot()).receipts.length,
      aiKillSwitch: policy.aiKillSwitch,
    });
    const brief: WorkspaceSnapshot['shiftBrief'] = { text: res.text, generatedAt: nowIso(), source: res.source };
    await this.deps.uow.run(async () => {
      await repos.briefs.upsert({ tenantId: actor.tenantId, kind: 'REFRESHED', brief });
    });
    return { ...brief };
  }
}
