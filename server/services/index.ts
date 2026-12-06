/**
 * Service container: createServices({ persistence, connectors, storage }) wires the repositories,
 * unit of work, realtime hub, bank connector and object storage into the service layer.
 * PERSISTENCE=memory today; Phase 4/5 adds a MongoDB container with the same services.
 */
import { createTenantQuotas, type QuotaStore, type TenantQuotas } from '../quota.ts';
import { MockBankConnector } from '../connectors/mockBankConnector.ts';
import { withSystemContext } from '../context/requestContext.ts';
import type { Database } from '../persistence/database.ts';
import { createMemoryDatabase } from '../persistence/memory/memoryRepositories.ts';
import { readableTenantsForContext, DEMO_TENANTS } from '../persistence/tenantGuard.ts';
import { RealtimeHub } from '../realtime/realtimeHub.ts';
import { MemoryObjectStorage, type ObjectStorage } from '../storage/objectStorage.ts';
import { currentContext, SYSTEM_ACTOR } from '../context/requestContext.ts';
import { DEFAULT_VELORA_POLICY } from '../../src/domain/riskEngine.ts';
import type { ActorContext } from '../../src/domain/types.ts';
import { AccessService } from './accessService.ts';
import { ActionService } from './actionService.ts';
import { BriefService } from './briefService.ts';
import { CaseService } from './caseService.ts';
import { CustomerAssuranceService } from './customerService.ts';
import { DocumentService } from './documentService.ts';
import { OutboxDispatcher, type DispatcherOptions } from './outboxDispatcher.ts';
import { OversightAuditService, type OversightAuditOptions } from './oversightAuditService.ts';
import { PolicyService } from './policyService.ts';
import { ReadModelService } from './readModelService.ts';
import { ScenarioService } from './scenarioService.ts';
import { StressService } from './stressService.ts';
import { Telemetry, type ServiceDeps } from './support.ts';

const DEMO_INSTITUTION_NAMES: Record<string, string> = {
  'tenant-velora-demo': 'Velora Demo Bank',
  'tenant-northstar-demo': 'Northstar Demo Bank',
  'tenant-orbis-demo': 'Orbis Demo Bank',
};

export interface VyzeServices {
  deps: ServiceDeps;
  db: Database;
  connector: MockBankConnector;
  access: AccessService;
  scenarios: ScenarioService;
  cases: CaseService;
  actions: ActionService;
  dispatcher: OutboxDispatcher;
  customers: CustomerAssuranceService;
  documents: DocumentService;
  policies: PolicyService;
  briefs: BriefService;
  stress: StressService;
  readModel: ReadModelService;
  /** Lawful-oversight access audit (per-case, document Q&A, exports). */
  oversight: OversightAuditService;
  /** Per-tenant quotas over the database's quota store. */
  quotas: TenantQuotas;
  /** Resolves once the database is bootstrapped (fresh: policies + P0; restart: as persisted). */
  ready: Promise<void>;
  /** Stops workers (stress, dispatcher sweep). Does not close the database. */
  shutdown(): Promise<void>;
}

export interface CreateServicesOptions {
  objects?: ObjectStorage;
  connector?: MockBankConnector;
  dispatcher?: DispatcherOptions;
  hub?: RealtimeHub;
  /** Actor credited with the bootstrap scenario load (narrative attribution only). */
  bootstrapActor?: ActorContext;
  initialScenarioId?: string;
  /** Existing database (restart / multi-instance tests). Default: a fresh in-memory database. */
  database?: Database;
  oversight?: OversightAuditOptions;
  /** Quota counter store. Default: the database's own (memory: in-process). */
  quotaStore?: QuotaStore;
  /**
   * Initialise an EMPTY workspace (policies, institutions, initial scenario). Default true
   * (memory adapter, tests). The server in PERSISTENCE=mongo passes false: initialisation is the
   * explicit `npm run db -- seed workspace` command, and an uninitialised database is refused.
   * A persisted workspace is never reloaded either way.
   */
  bootstrapWorkspace?: boolean;
}

export function createServices(opts: CreateServicesOptions = {}): VyzeServices {
  const db = opts.database ?? createMemoryDatabase();
  const uow = db.uow;
  const connector = opts.connector ?? new MockBankConnector();
  const deps: ServiceDeps = {
    repos: db.repos,
    uow,
    hub: opts.hub ?? new RealtimeHub(),
    connector,
    objects: opts.objects ?? new MemoryObjectStorage(),
    telemetry: new Telemetry(),
    readableTenants: () => readableTenantsForContext(currentContext('tenant read'), db.activeScenarioId()),
  };

  const access = new AccessService(deps);
  const scenarios = new ScenarioService(deps, access);
  const cases = new CaseService(deps, access);
  const actions = new ActionService(deps, access, cases);
  const dispatcher = new OutboxDispatcher(deps, cases, opts.dispatcher);
  actions.dispatcher = dispatcher;
  const customers = new CustomerAssuranceService(deps, access, cases);
  const documents = new DocumentService(deps, access, cases);
  const policies = new PolicyService(deps, scenarios);
  const readModel = new ReadModelService(deps);
  const briefs = new BriefService(deps, readModel);
  const stress = new StressService(deps, access);
  const oversight = new OversightAuditService(deps, opts.oversight);
  const quotas = createTenantQuotas(opts.quotaStore ?? db.quotaStore);
  scenarios.stopStressWorker = () => stress.stop();

  // Fresh database: seed policies and load the initial scenario. Restart (persisted workspace):
  // keep everything as stored and let the dispatcher sweep resume pending outbox work.
  const ready = withSystemContext('bootstrap', async () => {
    const ws = await db.repos.workspace.get();
    if (ws.scenarioRunCounter === 0 && opts.bootstrapWorkspace === false) {
      throw new Error(
        'The database has no initialised workspace. Run `npm run db -- seed workspace` with the migration user first.'
      );
    }
    if (ws.scenarioRunCounter === 0) {
      await uow.run(async () => {
        const createdAt = new Date().toISOString();
        for (const tenantId of DEMO_TENANTS) {
          await db.repos.policies.save({ ...DEFAULT_VELORA_POLICY, tenantId });
          const name = DEMO_INSTITUTION_NAMES[tenantId] ?? tenantId;
          await db.repos.institutions.upsert({
            id: tenantId,
            tenantId,
            legalName: name,
            shortName: name.split(' ')[0],
            kind: 'BANK',
            country: 'IN',
            status: 'ACTIVE',
            createdAt,
          });
        }
      });
      await scenarios.loadAsSystem(opts.initialScenarioId ?? 'velora-p0-flagship', opts.bootstrapActor ?? SYSTEM_ACTOR);
    }
    if (opts.dispatcher?.autoDispatch !== false) dispatcher.start();
  });

  return {
    deps,
    db,
    connector,
    access,
    scenarios,
    cases,
    actions,
    dispatcher,
    customers,
    documents,
    policies,
    briefs,
    stress,
    readModel,
    oversight,
    quotas,
    ready,
    async shutdown() {
      stress.stop();
      await dispatcher.stop();
    },
  };
}
