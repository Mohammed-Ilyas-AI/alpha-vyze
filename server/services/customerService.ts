/**
 * CustomerAssuranceService (was AlphaVyzeStore.sendCustomerContact / recordCustomerReply).
 * Hard truth rule preserved: SMS / WhatsApp replies never verify identity; only a trusted
 * bank-app step-up reaches VERIFIED.
 */
import {
  assertCustomerVerificationTransition,
  assertNoSensitiveSecrets,
  DomainConflictError,
} from '../../src/domain/stateMachines.ts';
import type { CaseRecord, CustomerVerificationRecord } from '../../src/domain/types.ts';
import { currentActor } from '../context/requestContext.ts';
import { cloneDoc } from '../persistence/memory/memoryCollection.ts';
import type { AccessService } from './accessService.ts';
import type { CaseService } from './caseService.ts';
import { audit, emit, nowIso, type ServiceDeps } from './support.ts';

export class CustomerAssuranceService {
  constructor(
    private readonly deps: ServiceDeps,
    private readonly access: AccessService,
    private readonly cases: CaseService
  ) {}

  private async verificationOrThrow(caseId: string): Promise<CustomerVerificationRecord> {
    const cv = await this.deps.repos.customerVerifications.get(caseId);
    if (!cv) {
      throw new DomainConflictError('CUSTOMER_RECORD_MISSING', 'Customer verification record not found.', 404);
    }
    return cloneDoc(cv);
  }

  async sendContact(
    caseId: string,
    channel: 'SMS_SANDBOX' | 'WHATSAPP_SANDBOX' | 'EMAIL_SANDBOX',
    customText: string | undefined
  ): Promise<CustomerVerificationRecord> {
    const actor = currentActor();
    this.access.assertCanOperate('Auditor role cannot send customer contact.', actor);
    return this.deps.uow.run(async () => {
      const c = await this.cases.getCaseOrThrow(caseId);
      const cv = await this.verificationOrThrow(c.id);
      const messageText = customText?.trim() || cv.draftText;
      assertNoSensitiveSecrets(messageText);

      if (cv.status === 'NOT_STARTED' || cv.status === 'TIMED_OUT') {
        assertCustomerVerificationTransition(cv.status, 'CONTACT_SENT', channel);
        cv.status = 'CONTACT_SENT';
      }
      const now = nowIso();
      cv.draftText = messageText;
      cv.lastUpdatedAt = now;
      cv.note = `Sandbox alert sent via ${channel}. Waiting for customer response (only trusted bank-app step-up can reach VERIFIED).`;
      cv.messages.push({
        id: `MSG-${cv.messages.length + 1}`,
        direction: 'OUTBOUND_SENT',
        channel,
        text: messageText,
        timestamp: now,
        verificationImpact: 'Transitioned to CONTACT_SENT (sandbox only)',
      });
      const saved = await this.deps.repos.customerVerifications.save(cv);

      if (c.status === 'INVESTIGATING' || c.status === 'ACTION_PENDING') {
        await this.deps.repos.cases.save({ ...c, status: 'AWAITING_CUSTOMER' } as CaseRecord);
      }
      await audit(this.deps, {
        actor,
        eventType: 'CUSTOMER_CONTACT_SENT',
        entityType: 'CUSTOMER',
        entityId: c.id,
        summary: `Dispatched draft-only customer alert via ${channel} (zero OTP/PIN requested).`,
        tenantId: actor.tenantId,
      });
      emit(this.deps, 'customer:updated', saved, c.tenantId);
      return saved;
    });
  }

  async recordReply(
    caseId: string,
    channel: 'SMS_SANDBOX' | 'WHATSAPP_SANDBOX' | 'TRUSTED_BANK_APP',
    replyText: string,
    verifiedDecision: 'CONFIRMED_FRAUD' | 'CONFIRMED_LEGIT' | undefined
  ): Promise<CustomerVerificationRecord> {
    const actor = currentActor();
    this.access.assertCanOperate('Auditor role cannot mutate verification state.', actor);
    assertNoSensitiveSecrets(replyText);
    return this.deps.uow.run(async () => {
      const c = await this.cases.getCaseOrThrow(caseId);
      const cv = await this.verificationOrThrow(c.id);
      const now = nowIso();

      if (channel === 'TRUSTED_BANK_APP') {
        if (cv.status === 'NOT_STARTED') {
          assertCustomerVerificationTransition(cv.status, 'CONTACT_SENT', 'SMS_SANDBOX');
          cv.status = 'CONTACT_SENT';
        }
        assertCustomerVerificationTransition(cv.status, 'VERIFIED', 'TRUSTED_BANK_APP');
        cv.status = 'VERIFIED';
        cv.lastUpdatedAt = now;
        cv.note =
          verifiedDecision === 'CONFIRMED_FRAUD'
            ? 'Cryptographically signed Velora Bank App step-up VERIFIED: Customer confirmed transfers are UNAUTHORIZED FRAUD.'
            : 'Cryptographically signed Velora Bank App step-up VERIFIED: Customer authenticated via biometric token.';
        cv.messages.push({
          id: `MSG-${cv.messages.length + 1}`,
          direction: 'TRUSTED_APP_STEP_UP',
          channel: 'TRUSTED_BANK_APP',
          text: replyText,
          timestamp: now,
          verificationImpact: 'Transitioned to VERIFIED via signed bank-app step-up',
        });
      } else {
        // HARD TRUTH RULE: SMS / WhatsApp "YES" NEVER verifies identity -> RESPONSE_RECEIVED_UNVERIFIED
        if (cv.status === 'NOT_STARTED') {
          assertCustomerVerificationTransition(cv.status, 'CONTACT_SENT', channel);
          cv.status = 'CONTACT_SENT';
        }
        if (cv.status !== 'RESPONSE_RECEIVED_UNVERIFIED') {
          assertCustomerVerificationTransition(cv.status, 'RESPONSE_RECEIVED_UNVERIFIED', channel);
          cv.status = 'RESPONSE_RECEIVED_UNVERIFIED';
        }
        cv.lastUpdatedAt = now;
        cv.note = `Inbound ${channel} reply received ("${replyText}") — strictly held at RESPONSE_RECEIVED_UNVERIFIED. SMS/WhatsApp is never identity proof; complete Trusted Bank-App Step-Up to verify.`;
        cv.messages.push({
          id: `MSG-${cv.messages.length + 1}`,
          direction: 'INBOUND_UNVERIFIED',
          channel,
          text: replyText,
          timestamp: now,
          verificationImpact: 'Hard Truth Rule: Stays RESPONSE_RECEIVED_UNVERIFIED (NOT identity proof)',
        });
      }
      const saved = await this.deps.repos.customerVerifications.save(cv);
      await audit(this.deps, {
        actor,
        eventType: channel === 'TRUSTED_BANK_APP' ? 'CUSTOMER_STEP_UP_VERIFIED' : 'CUSTOMER_UNVERIFIED_REPLY',
        entityType: 'CUSTOMER',
        entityId: c.id,
        summary: cv.note,
        tenantId: actor.tenantId,
      });
      emit(this.deps, 'customer:updated', saved, c.tenantId);
      return saved;
    });
  }
}
