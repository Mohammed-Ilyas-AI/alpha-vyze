/**
 * Service container: createServices({ persistence, connectors, storage }) wires the repositories,
 * unit of work, realtime hub, bank connector and object storage into the service layer.
 * PERSISTENCE=memory today; Phase 4/5 adds a MongoDB container with the same services.
 */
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
  scenarios.stopStressWorker = () => stress.stop();

  // Fresh database: seed policies and load the initial scenario. Restart (persisted workspace):
  // keep everything as stored and let the dispatcher sweep resume pending outbox work.
  const ready = withSystemContext('bootstrap', async () => {
    const ws = await db.repos.workspace.get();
    if (ws.scenarioRunCounter === 0) {
      await uow.run(async () => {
        for (const tenantId of DEMO_TENANTS) {
          await db.repos.policies.save({ ...DEFAULT_VELORA_POLICY, tenantId });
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
    ready,
    async shutdown() {
      stress.stop();
      await dispatcher.stop();
    },
  };
}
