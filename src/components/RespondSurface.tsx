import { useMemo, useState } from 'react';
import {
  CheckCircle2,
  RotateCcw,
  Send,
  ShieldCheck,
  ShieldX,
  Smartphone,
  UserCheck,
  XCircle,
} from 'lucide-react';
import type {
  ActionType,
  ActorContext,
  CaseRecord,
  WorkspaceSnapshot,
} from '../domain/types';
import { formatINR } from '../domain/types';
import { TruthChainRibbon } from './TruthChainRibbon';

interface RespondSurfaceProps {
  view?: 'action-desk' | 'customer-assurance';
  snapshot: WorkspaceSnapshot;
  activeCase: CaseRecord | null;
  actors: ActorContext[];
  onSwitchActor: (actorId: string) => void;
  onProposeAction: (payload: {
    caseId: string;
    actionType: ActionType;
    targetTransactionId?: string;
    rationale: string;
  }) => Promise<void>;
  onApproveAction: (actionId: string, revision: number) => Promise<void>;
  onRejectAction: (actionId: string) => Promise<void>;
  onExecuteAction: (actionId: string) => Promise<{ idempotentReplay?: boolean } | void>;
  onSendCustomerContact: (
    caseId: string,
    channel: 'SMS_SANDBOX' | 'WHATSAPP_SANDBOX' | 'EMAIL_SANDBOX',
    text: string
  ) => Promise<void>;
  onRecordCustomerReply: (
    caseId: string,
    channel: 'SMS_SANDBOX' | 'WHATSAPP_SANDBOX' | 'TRUSTED_BANK_APP',
    replyText: string,
    verifiedDecision?: 'CONFIRMED_FRAUD' | 'CONFIRMED_LEGIT'
  ) => Promise<void>;
}

export function RespondSurface({
  snapshot,
  activeCase,
  actors,
  onSwitchActor,
  onProposeAction,
  onApproveAction,
  onRejectAction,
  onExecuteAction,
  onSendCustomerContact,
  onRecordCustomerReply,
  view = 'action-desk',
}: RespondSurfaceProps) {
  const [actionType, setActionType] = useState<ActionType>('HOLD_PAYMENT');
  const [targetTxnId, setTargetTxnId] = useState<string>('');
  const [rationale, setRationale] = useState(
    'Rapid drain velocity above ₹3,00,000 across 4+ intents following untrusted device login and new beneficiary enrollment.'
  );
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const isReadOnly = snapshot.actor.role === 'AUDITOR';

  const targetAccountTxs = useMemo(() => {
    if (!activeCase) return [];
    return snapshot.transactions.filter(
      (t) =>
        t.opaqueAccountToken === activeCase.opaqueAccountToken &&
        t.category !== 'ORDINARY'
    );
  }, [snapshot.transactions, activeCase]);

  const effectiveTargetTxnId =
    targetTxnId ||
    targetAccountTxs.find((t) => t.paymentStatus === 'PENDING')?.id ||
    targetAccountTxs[0]?.id ||
    '';

  const caseActions = useMemo(
    () =>
      activeCase
        ? snapshot.actions.filter((a) => a.caseId === activeCase.id)
        : [],
    [snapshot.actions, activeCase]
  );

  const caseReceipts = useMemo(
    () =>
      activeCase
        ? snapshot.receipts.filter((r) => r.caseId === activeCase.id)
        : [],
    [snapshot.receipts, activeCase]
  );

  const customerVerification = activeCase
    ? snapshot.customerVerifications[activeCase.id]
    : undefined;

  const [draftText, setDraftText] = useState<string>('');
  const displayedDraft = draftText || customerVerification?.draftText || '';

  if (!activeCase) {
    return (
      <div className="vyze-card p-10 text-center text-sm text-slate-500">
        No active case inside {snapshot.actor.bankName}. Switch to Vaigai Bank to govern actions and customer assurance.
      </div>
    );
  }

  const approverActor = actors.find((a) => a.role === 'APPROVER');

  const runAction = async (
    fn: () => Promise<string | void>,
    defaultSuccessMessage: string
  ) => {
    setBusy(true);
    setFeedback(null);
    try {
      const customMessage = await fn();
      setFeedback({ kind: 'ok', text: customMessage || defaultSuccessMessage });
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Governance rule blocked operation.',
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div id="resp-actions" className="space-y-6" data-testid={view === 'action-desk' ? 'page-action-desk' : 'page-customer-assurance'}>
      <header>
        <div className="text-[11px] font-mono font-semibold tracking-wide text-[#1769E0]">
          {view === 'action-desk' ? 'RESPOND · 09' : 'RESPOND · 10'}
        </div>
        <h1 className="font-display text-xl font-bold text-[#102B50] mt-0.5">
          {view === 'action-desk' ? 'Action Desk' : 'Customer Assurance Desk'}
        </h1>
        <p className="text-xs text-[#64748B] mt-1 max-w-2xl">
          {view === 'action-desk'
            ? `Case ${activeCase.displayCode} · proposals are policy-evaluated, need a second person to approve, and only then go to the sandbox bank connector.`
            : `Case ${activeCase.displayCode} · verify the customer through trusted sandbox channels. VYZE never asks for OTPs, PINs or passwords.`}
        </p>
      </header>
      <TruthChainRibbon stages={activeCase.truthChain} />

      {feedback && (
        <div
          role="status"
          className={`px-4 py-3 rounded-xl border text-xs flex flex-wrap items-center justify-between gap-2 ${
            feedback.kind === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-rose-50 border-rose-200 text-rose-800'
          }`}
        >
          <span className="font-medium">{feedback.text}</span>
          {feedback.kind === 'err' &&
            feedback.text.includes('Four-eyes') &&
            approverActor && (
              <button
                type="button"
                onClick={() => onSwitchActor(approverActor.actorId)}
                className="px-3 py-1 rounded-lg bg-[#2563EB] text-white font-semibold whitespace-nowrap shrink-0"
              >
                Switch to {approverActor.displayName} (Approver)
              </button>
            )}
        </div>
      )}

      <div className="grid grid-cols-1 gap-5 items-start">
        {/* Governed Action Desk */}
        <div className={`space-y-5 ${view === 'action-desk' ? '' : 'hidden'}`}>
          {/* Propose Financial Action */}
          <section className="vyze-card p-5 space-y-4">
            <div>
              <h2 className="font-display text-base font-bold text-[#0F1E46]">
                Governed Action Desk — Propose Protective Action
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Acting as <span className="font-semibold text-slate-800">{snapshot.actor.displayName}</span> ({snapshot.actor.role}) · Proposing creates a governed draft only; nothing executes until 4-eyes approval &amp; connector dispatch
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="action-type" className="block text-xs font-medium text-slate-600 mb-1">
                  Action Type
                </label>
                <select
                  id="action-type"
                  value={actionType}
                  onChange={(e) => setActionType(e.target.value as ActionType)}
                  className="w-full bg-[#F4F7FC] border border-[#DCE6F5] rounded-xl px-3 py-2 text-xs text-slate-900 focus:outline-none focus:border-[#2563EB]"
                >
                  <option value="HOLD_PAYMENT">HOLD_PAYMENT (Payment Leg)</option>
                  <option value="FREEZE_BENEFICIARY">FREEZE_BENEFICIARY</option>
                  <option value="STEP_UP_CHALLENGE">STEP_UP_CHALLENGE</option>
                  <option value="ESCALATE_TIER2">ESCALATE_TIER2</option>
                </select>
              </div>

              <div>
                <label htmlFor="target-txn" className="block text-xs font-medium text-slate-600 mb-1">
                  Target Payment Leg
                </label>
                <select
                  id="target-txn"
                  value={effectiveTargetTxnId}
                  onChange={(e) => setTargetTxnId(e.target.value)}
                  className="w-full bg-[#F4F7FC] border border-[#DCE6F5] rounded-xl px-3 py-2 font-mono text-xs text-slate-900 focus:outline-none focus:border-[#2563EB]"
                >
                  {targetAccountTxs.map((tx) => (
                    <option key={tx.id} value={tx.id}>
                      {tx.id} · {formatINR(tx.amount)} · {tx.paymentStatus}
                      {tx.paymentStatus === 'SETTLED' ? ' (Finality 409 Test)' : ''}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label htmlFor="action-rationale" className="block text-xs font-medium text-slate-600 mb-1">
                Evidence-Grounded Rationale
              </label>
              <textarea
                id="action-rationale"
                rows={2}
                value={rationale}
                onChange={(e) => setRationale(e.target.value)}
                className="w-full bg-[#F4F7FC] border border-[#DCE6F5] rounded-xl px-3 py-2 text-xs text-slate-900 focus:outline-none focus:border-[#2563EB]"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] text-slate-500">
                Mode: <span className="font-mono font-semibold text-amber-600">SIMULATED_EXECUTION</span> · Expiry {snapshot.policy.actionExpiryMinutes}m
              </span>
              <button
                type="button"
                disabled={busy || isReadOnly}
                onClick={() =>
                  void runAction(
                    () =>
                      onProposeAction({
                        caseId: activeCase.id,
                        actionType,
                        targetTransactionId:
                          actionType === 'HOLD_PAYMENT' ? effectiveTargetTxnId : undefined,
                        rationale,
                      }),
                    `Proposed ${actionType} (NOT executed yet — awaiting 4-eyes approval).`
                  )
                }
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold bg-gradient-to-r from-[#1E74FD] to-[#2563EB] hover:from-[#1D6CF2] hover:to-[#1D4ED8] text-white rounded-xl shadow-xs whitespace-nowrap shrink-0 disabled:opacity-50"
              >
                <ShieldCheck className="w-3.5 h-3.5" aria-hidden="true" />
                Propose Action
              </button>
            </div>
          </section>

          {/* Action Proposals Queue */}
          <section className="vyze-card overflow-hidden">
            <div className="px-5 py-3.5 border-b border-[#E6ECF5] flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="font-display text-sm font-bold text-[#0F1E46]">
                  Action Proposals Queue ({caseActions.length})
                </h3>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Proposed ≠ Approved ≠ Executed · 4-eyes requires an approver distinct from the proposer
                </p>
              </div>
              {approverActor && snapshot.actor.actorId !== approverActor.actorId && (
                <button
                  type="button"
                  onClick={() => onSwitchActor(approverActor.actorId)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-[#1D4ED8] hover:bg-[#E1ECFF] bg-[#EFF5FF] border border-[#D4E3FA] rounded-xl whitespace-nowrap shrink-0"
                >
                  <UserCheck className="w-3.5 h-3.5" aria-hidden="true" />
                  Switch to {approverActor.displayName} (4-Eyes)
                </button>
              )}
            </div>

            {caseActions.length === 0 ? (
              <div className="p-6 text-xs text-slate-500 text-center">
                No action proposals drafted yet for {activeCase.displayCode}. Use the form above or type &ldquo;Propose hold&rdquo; in the voice bar.
              </div>
            ) : (
              <div className="divide-y divide-[#EEF2F8]">
                {caseActions.map((act) => {
                  const canApprove = act.status === 'APPROVAL_REQUIRED';
                  const canExecute =
                    act.status === 'APPROVED' || act.status === 'AUTO_PERMITTED';
                  const isSelfApprover =
                    snapshot.policy.requireFourEyesApproval &&
                    act.proposerId === snapshot.actor.actorId;

                  return (
                    <div key={act.id} className="p-4 space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <span className="font-mono font-bold text-[#0F1E46]">{act.id}</span>
                          <span className="text-slate-300">·</span>
                          <span className="font-mono font-semibold text-[#2563EB]">{act.actionType}</span>
                          {act.targetTransactionId && (
                            <>
                              <span className="text-slate-300">·</span>
                              <span className="font-mono text-slate-700">{act.targetTransactionId}</span>
                            </>
                          )}
                          <span className="text-slate-300">·</span>
                          <span
                            className={`font-mono font-bold ${
                              act.status === 'ACKNOWLEDGED'
                                ? 'text-emerald-600'
                                : act.status === 'FAILED' || act.status === 'REJECTED'
                                  ? 'text-rose-600'
                                  : 'text-amber-600'
                            }`}
                          >
                            {act.status}
                          </span>
                        </div>
                        {act.amount && (
                          <span className="font-mono text-xs font-bold tabular-nums text-[#0F1E46]">
                            {formatINR(act.amount)}
                          </span>
                        )}
                      </div>

                      <p className="text-xs text-slate-600">{act.rationale}</p>

                      <div className="text-[11px] text-slate-500 flex flex-wrap gap-x-3 gap-y-1 font-mono">
                        <span>Proposer: {act.proposerName}</span>
                        {act.approverName && <span>Approver: {act.approverName}</span>}
                        <span>Rev: {act.revision}</span>
                        <span>Key: {act.actionExecutionKey}</span>
                      </div>

                      {act.failureReason && (
                        <div className="text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
                          {act.failureReason}
                        </div>
                      )}

                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        {canApprove && (
                          <>
                            <button
                              type="button"
                              disabled={busy || isReadOnly}
                              onClick={() =>
                                void runAction(
                                  () => onApproveAction(act.id, act.revision),
                                  `4-eyes approved ${act.id} as ${snapshot.actor.displayName}. Ready for connector dispatch.`
                                )
                              }
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl whitespace-nowrap"
                            >
                              <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                              {isSelfApprover
                                ? 'Test Self-Approval (Blocked by 4-Eyes)'
                                : 'Approve (4-Eyes)'}
                            </button>

                            <button
                              type="button"
                              disabled={busy || isReadOnly}
                              onClick={() =>
                                void runAction(
                                  () => onRejectAction(act.id),
                                  `Rejected proposal ${act.id}.`
                                )
                              }
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 hover:text-slate-900 bg-[#F4F7FC] border border-[#DCE6F5] rounded-xl whitespace-nowrap"
                            >
                              <XCircle className="w-3.5 h-3.5" aria-hidden="true" />
                              Reject
                            </button>
                          </>
                        )}

                        {canExecute && (
                          <button
                            type="button"
                            disabled={busy || isReadOnly}
                            onClick={() =>
                              void runAction(async () => {
                                const res = await onExecuteAction(act.id);
                                if (res?.idempotentReplay) {
                                  return `Idempotent replay verified for ${act.id} — existing connector receipt returned with zero duplicate hold.`;
                                }
                              }, `Mock-bank connector acknowledged ${act.id} [SIMULATED_EXECUTION].`)
                            }
                            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold bg-[#2563EB] hover:bg-[#1D4ED8] text-white rounded-xl whitespace-nowrap"
                          >
                            Dispatch to Mock-Bank Connector
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Executed Mock-Bank Receipts */}
          <section className="vyze-card border-emerald-200 overflow-hidden">
            <div className="px-5 py-3.5 border-b border-emerald-100 bg-emerald-50/40">
              <h3 className="font-display text-sm font-bold text-[#0F1E46]">
                Executed Bank Connector Receipts ({caseReceipts.length})
              </h3>
              <p className="text-[11px] text-slate-600 mt-0.5">
                Authoritative connector acknowledgements clearly marked SIMULATED_EXECUTION · Idempotent by actionExecutionKey
              </p>
            </div>

            {caseReceipts.length === 0 ? (
              <div className="p-6 text-xs text-slate-500 text-center">
                No bank connector receipts yet — zero holds have been executed.
              </div>
            ) : (
              <div className="divide-y divide-[#EEF2F8]">
                {caseReceipts.map((rcpt) => (
                  <div key={rcpt.id} className="p-4 space-y-2 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-mono flex flex-wrap items-center gap-2">
                        <span className="text-emerald-700 font-bold">{rcpt.id}</span>
                        <span className="text-slate-300">·</span>
                        <span className="text-[#0F1E46] font-semibold">{rcpt.bankConnectorRef}</span>
                        <span className="text-slate-300">·</span>
                        <span className="text-amber-600 font-semibold">{rcpt.executionMode}</span>
                      </div>
                      <div className="flex items-center gap-3">
                        <span className="font-mono text-[11px] tabular-nums text-slate-500">
                          {rcpt.connectorLatencyMs}ms
                        </span>
                        <button
                          type="button"
                          disabled={busy || isReadOnly}
                          onClick={() =>
                            void runAction(async () => {
                              const res = await onExecuteAction(rcpt.actionId);
                              if (res?.idempotentReplay) {
                                return `Idempotent Replay Verified: Connector returned existing receipt ${rcpt.bankConnectorRef} (${rcpt.id}) with zero duplicate hold.`;
                              }
                            }, `Connector returned receipt ${rcpt.bankConnectorRef}.`)
                          }
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-semibold text-[#1D4ED8] hover:bg-[#E1ECFF] bg-[#EFF5FF] border border-[#D4E3FA] rounded-lg whitespace-nowrap disabled:opacity-50"
                        >
                          <RotateCcw className="w-3 h-3" aria-hidden="true" />
                          Idempotent Replay Test
                        </button>
                      </div>
                    </div>
                    <p className="text-slate-600">{rcpt.message}</p>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>

        {/* RIGHT COLUMN (5 cols): Customer Assurance Desk */}
        <section id="resp-customer" className={`vyze-card overflow-hidden ${view === 'customer-assurance' ? '' : 'hidden'}`}>
          <div className="px-5 py-4 border-b border-[#E6ECF5]">
            <div className="flex items-center justify-between gap-2">
              <h2 className="font-display text-base font-bold text-[#0F1E46]">
                Customer Assurance Desk (A08)
              </h2>
              <span
                className={`font-mono text-xs font-bold ${
                  customerVerification?.status === 'VERIFIED'
                    ? 'text-emerald-600'
                    : customerVerification?.status === 'RESPONSE_RECEIVED_UNVERIFIED'
                      ? 'text-amber-600'
                      : 'text-[#2563EB]'
                }`}
              >
                {customerVerification?.status ?? 'NOT_STARTED'}
              </span>
            </div>
            <p className="text-xs text-slate-500 mt-1">
              {customerVerification?.customerName} ({customerVerification?.maskedPhone}) · Hard truth rule: SMS/WhatsApp replies stay RESPONSE_RECEIVED_UNVERIFIED
            </p>
          </div>

          <div className="p-5 space-y-5">
            <div className="space-y-2">
              <label htmlFor="customer-draft" className="block text-xs font-semibold text-slate-700">
                Outreach Draft (Never requests OTP, PIN, or password)
              </label>
              <textarea
                id="customer-draft"
                rows={3}
                value={displayedDraft}
                onChange={(e) => setDraftText(e.target.value)}
                className="w-full bg-[#F4F7FC] border border-[#DCE6F5] rounded-xl px-3 py-2 text-xs text-slate-900 leading-relaxed focus:outline-none focus:border-[#2563EB]"
              />
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy || isReadOnly}
                  onClick={() =>
                    void runAction(
                      () => onSendCustomerContact(activeCase.id, 'SMS_SANDBOX', displayedDraft),
                      'Dispatched sandbox SMS outreach (CONTACT_SENT).'
                    )
                  }
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-[#EFF5FF] hover:bg-[#E1ECFF] text-[#1D4ED8] border border-[#D4E3FA] rounded-xl whitespace-nowrap disabled:opacity-50"
                >
                  <Send className="w-3.5 h-3.5" aria-hidden="true" />
                  Send SMS Sandbox
                </button>
                <button
                  type="button"
                  disabled={busy || isReadOnly}
                  onClick={() =>
                    void runAction(
                      () =>
                        onSendCustomerContact(activeCase.id, 'WHATSAPP_SANDBOX', displayedDraft),
                      'Dispatched sandbox WhatsApp outreach (CONTACT_SENT).'
                    )
                  }
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-[#EFF5FF] hover:bg-[#E1ECFF] text-[#1D4ED8] border border-[#D4E3FA] rounded-xl whitespace-nowrap disabled:opacity-50"
                >
                  <Send className="w-3.5 h-3.5" aria-hidden="true" />
                  Send WhatsApp Sandbox
                </button>
              </div>
            </div>

            <div className="border-t border-[#E6ECF5] pt-4 space-y-3">
              <div className="text-xs font-semibold text-slate-700">
                Verification Channel Truth Simulators
              </div>

              <div className="space-y-2">
                <button
                  type="button"
                  disabled={busy || isReadOnly || customerVerification?.status === 'VERIFIED'}
                  onClick={() =>
                    void runAction(
                      () =>
                        onRecordCustomerReply(
                          activeCase.id,
                          'SMS_SANDBOX',
                          'YES, I recognize this transfer'
                        ),
                      'Recorded inbound SMS "YES" — strictly held at RESPONSE_RECEIVED_UNVERIFIED (never identity proof).'
                    )
                  }
                  className="w-full text-left px-3.5 py-2.5 rounded-xl bg-amber-50/70 hover:bg-amber-50 border border-amber-200 transition-colors disabled:opacity-50"
                >
                  <div className="flex items-center justify-between gap-2 text-xs font-bold text-amber-800">
                    <span>Simulate Inbound SMS &ldquo;YES&rdquo;</span>
                    <ShieldX className="w-3.5 h-3.5 text-amber-600" aria-hidden="true" />
                  </div>
                  <p className="text-[11px] text-amber-700/80 mt-0.5">
                    Proves hard truth rule: SMS reply stays RESPONSE_RECEIVED_UNVERIFIED
                  </p>
                </button>

                <button
                  type="button"
                  disabled={busy || isReadOnly || customerVerification?.status === 'VERIFIED'}
                  onClick={() =>
                    void runAction(
                      () =>
                        onRecordCustomerReply(
                          activeCase.id,
                          'TRUSTED_BANK_APP',
                          'Signed Biometric Step-Up: Customer confirmed transfers are UNAUTHORIZED FRAUD',
                          'CONFIRMED_FRAUD'
                        ),
                      'Signed Vaigai Bank App Step-Up completed — status transitioned to VERIFIED.'
                    )
                  }
                  className="w-full text-left px-3.5 py-2.5 rounded-xl bg-emerald-50/80 hover:bg-emerald-50 border border-emerald-200 transition-colors disabled:opacity-50"
                >
                  <div className="flex items-center justify-between gap-2 text-xs font-bold text-emerald-800">
                    <span>Complete Trusted Bank-App Step-Up</span>
                    <Smartphone className="w-3.5 h-3.5 text-emerald-600" aria-hidden="true" />
                  </div>
                  <p className="text-[11px] text-emerald-700/80 mt-0.5">
                    Cryptographically signed in-app confirmation — transitions to VERIFIED
                  </p>
                </button>
              </div>
            </div>

            <div className="border-t border-[#E6ECF5] pt-4 space-y-2.5">
              <div className="text-xs font-semibold text-slate-500">
                Verification Audit Thread ({customerVerification?.messages.length ?? 0})
              </div>
              {customerVerification?.note && (
                <p className="text-xs text-slate-700 bg-[#F8FAFF] border border-[#E6ECF5] rounded-xl p-3 leading-relaxed">
                  {customerVerification.note}
                </p>
              )}
              {customerVerification?.messages.map((m) => (
                <div
                  key={m.id}
                  className="rounded-xl bg-[#F8FAFF] border border-[#E6ECF5] p-3 text-xs space-y-1"
                >
                  <div className="flex items-center justify-between gap-2 font-mono text-[11px]">
                    <span className="font-semibold text-[#2563EB]">{m.channel}</span>
                    <span className="text-slate-400 tabular-nums">
                      {new Date(m.timestamp).toLocaleTimeString('en-IN', {
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                        hour12: false,
                      })}
                    </span>
                  </div>
                  <p className="text-slate-900 font-medium">{m.text}</p>
                  <div className="text-[11px] text-slate-500">{m.verificationImpact}</div>
                </div>
              ))}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
