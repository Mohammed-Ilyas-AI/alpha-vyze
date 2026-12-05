/**
 * DocumentService (was AlphaVyzeStore.registerAnalyzedDocument / askDocumentQuestion).
 * Document bytes go to object storage under tenants/<tenantId>/documents/<docId>; metadata goes to
 * the document repository. Gemini runs outside any transaction.
 */
import { assertNoSensitiveSecrets, DomainConflictError } from '../../src/domain/stateMachines.ts';
import type { AnalyzedDocumentRecord } from '../../src/domain/types.ts';
import { currentActor } from '../context/requestContext.ts';
import { analyzeForensicDocument, askForensicDocumentQuestion } from '../geminiService.ts';
import { tenantObjectKey } from '../storage/objectStorage.ts';
import type { AccessService } from './accessService.ts';
import type { CaseService } from './caseService.ts';
import { audit, emit, nowIso, type ServiceDeps } from './support.ts';

export class DocumentService {
  constructor(
    private readonly deps: ServiceDeps,
    private readonly access: AccessService,
    private readonly cases: CaseService
  ) {}

  async register(params: { caseId: string; fileName: string; mimeType: string; buffer: Buffer }): Promise<AnalyzedDocumentRecord> {
    const { repos, uow, objects } = this.deps;
    const actor = currentActor();
    this.access.assertCanOperate('Auditor role cannot upload case documents.', actor);
    const c = await this.cases.getCaseOrThrow(params.caseId);
    if (c.tenantId !== actor.tenantId) {
      throw new DomainConflictError(
        'TENANT_WRITE_FORBIDDEN',
        `Access denied (403): evidence can only be attached to ${actor.tenantId} cases. Cross-tenant access is read-only.`,
        403
      );
    }
    const evidenceId = `E-DOC-${String(await repos.sequences.next('DOC')).padStart(3, '0')}`;
    const policy = await repos.policies.get(c.tenantId);

    const record = await analyzeForensicDocument({
      buffer: params.buffer,
      fileName: params.fileName,
      mimeType: params.mimeType,
      caseId: c.id,
      tenantId: c.tenantId,
      uploadedBy: actor.displayName,
      evidenceId,
      aiKillSwitch: policy.aiKillSwitch,
    });

    // Blob first: a failed metadata commit leaves an orphan blob (harmless, swept on reload),
    // never metadata that points at missing bytes.
    await objects.put(tenantObjectKey(c.tenantId, 'documents', record.id), params.buffer);

    return uow.run(async () => {
      await repos.documents.insert(record, 'first');
      const latest = await this.cases.getCaseOrThrow(c.id);
      if (!latest.evidenceIds.includes(evidenceId)) {
        await repos.cases.save(
          await this.cases.withFreshTruthChain({ ...latest, evidenceIds: [...latest.evidenceIds, evidenceId] })
        );
      }
      await audit(this.deps, {
        actor,
        eventType: 'DOCUMENT_ANALYZED',
        entityType: 'DOCUMENT',
        entityId: record.id,
        summary: `Uploaded and analyzed ${record.fileName} (${evidenceId}) via ${record.modelUsed}; extracted ${record.extractedEntities.length} structured entities.`,
        tenantId: actor.tenantId,
      });
      emit(this.deps, 'document:analyzed', record, c.tenantId);
      return record;
    });
  }

  async ask(docId: string, question: string): Promise<AnalyzedDocumentRecord> {
    const { repos, uow, objects } = this.deps;
    const actor = currentActor();
    assertNoSensitiveSecrets(question);
    const doc = await this.access.readOrThrow(
      repos.documents,
      docId,
      () => new DomainConflictError('DOCUMENT_NOT_FOUND', `Document ${docId} not found.`, 404)
    );
    // Any role that can read the document may question it (unchanged); the Q&A is audited.
    const policy = await repos.policies.get(doc.tenantId);
    const answer = await askForensicDocumentQuestion({
      doc,
      rawBuffer: (await objects.get(tenantObjectKey(doc.tenantId, 'documents', doc.id))) ?? undefined,
      question,
      aiKillSwitch: policy.aiKillSwitch,
    });

    return uow.run(async () => {
      const latest = (await repos.documents.get(doc.id)) ?? doc;
      const next: AnalyzedDocumentRecord = {
        ...latest,
        qaHistory: [
          ...latest.qaHistory,
          { question, answer: answer.answer, groundedCitations: answer.groundedCitations, askedAt: nowIso() },
        ],
      };
      const saved = await repos.documents.save(next);
      await audit(this.deps, {
        actor,
        eventType: 'DOCUMENT_QA',
        entityType: 'DOCUMENT',
        entityId: doc.id,
        summary: `Document Q&A on ${doc.fileName} via ${answer.modelUsed}.`,
        tenantId: actor.tenantId,
      });
      return saved;
    });
  }
}
