/**
 * ALPHA VYZE — VYZE Command
 * Evidence-first, voice-driven financial fraud detection and response operations console.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  ArrowLeftRight,
  Bell,
  Building2,
  Check,
  ChevronDown,
  FileSearch,
  FileText,
  FlaskConical,
  FolderKanban,
  GitBranch,
  Globe2,
  LayoutDashboard,
  Menu,
  Search,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  UserCheck,
  Users,
  X,
} from 'lucide-react';
import { ApiError, vyzeApi, type SessionSummary } from './api/client';
import { SignInPanel } from './components/SignInPanel';
import { AdminSurface } from './components/AdminSurface';
import { InvestigateSurface } from './components/InvestigateSurface';
import { ObserveSurface } from './components/ObserveSurface';
import { RespondSurface } from './components/RespondSurface';
import { LiveDemoPilot } from './components/LiveDemoPilot';
import { VoiceCommandDock } from './components/VoiceCommandDock';
import type {
  ActionType,
  ActorContext,
  ActorRole,
  BankScope,
  CaseRecord,
  FundGraphSnapshot,
  ScenarioDescriptor,
  TenantId,
  TenantRiskPolicy,
  WorkspaceSnapshot,
} from './domain/types';

type SurfaceId = 'observe' | 'investigate' | 'respond' | 'admin';

interface NavSubItem {
  id: string;
  label: string;
  surface: SurfaceId;
  sectionId?: string;
  icon: typeof LayoutDashboard;
}

const SIDEBAR_GROUPS: Array<{ title: string; items: NavSubItem[] }> = [
  {
    title: 'OBSERVE',
    items: [
      { id: 'command-center', label: 'Command Center', surface: 'observe', icon: LayoutDashboard },
      { id: 'transactions', label: 'Transaction Explorer', surface: 'observe', sectionId: 'observe-transactions', icon: ArrowLeftRight },
      { id: 'alerts-events', label: 'Alert & Event Queue', surface: 'observe', icon: ShieldAlert },
      { id: 'scenario-lab', label: 'Scenario Lab', surface: 'observe', icon: FlaskConical },
    ],
  },
  {
    title: 'INVESTIGATE',
    items: [
      { id: 'case-observatory', label: 'Case Observatory', surface: 'investigate', icon: FolderKanban },
      { id: 'investigation-room', label: 'Investigation Room', surface: 'investigate', icon: FileSearch },
      { id: 'fund-map', label: 'Fund Map', surface: 'investigate', icon: GitBranch },
      { id: 'evidence-vault', label: 'Evidence Vault', surface: 'investigate', icon: FileText },
    ],
  },
  {
    title: 'RESPOND',
    items: [
      { id: 'action-desk', label: 'Action Desk', surface: 'respond', sectionId: 'resp-actions', icon: ShieldCheck },
      { id: 'customer-assurance', label: 'Customer Assurance', surface: 'respond', sectionId: 'resp-customer', icon: UserCheck },
    ],
  },
  {
    title: 'MANAGE',
    items: [
      { id: 'shift-reports', label: 'Shift Intelligence', surface: 'admin', sectionId: 'admin-audit', icon: FileText },
      { id: 'admin-console', label: 'Admin & Operations', surface: 'admin', sectionId: 'admin-top', icon: SlidersHorizontal },
    ],
  },
];

const BANK_DISPLAY_NAMES: Record<TenantId, string> = {
  'tenant-velora-demo': 'Vaigai Bank',
  'tenant-northstar-demo': 'Konkan Bank',
  'tenant-orbis-demo': 'Nandi Bank',
};

function getRoleProfileLabel(role?: ActorRole): string {
  if (!role || role === 'ANALYST') return 'FRAUD ANALYST';
  if (role === 'APPROVER') return '4-EYES APPROVER';
  if (role === 'AUDITOR') return 'COMPLIANCE AUDITOR';
  return 'LAWFUL OVERSIGHT';
}

function getRoleAvatarBadge(role?: ActorRole): string {
  if (!role || role === 'ANALYST') return 'FA';
  if (role === 'APPROVER') return '4E';
  if (role === 'AUDITOR') return 'CA';
  return 'LO';
}

export default function App() {
  // Signed-in persona (userId). Empty until the server session is known; identity itself lives
  // only in the HttpOnly session cookie.
  const [actorId, setActorId] = useState<string>('');
  const [authState, setAuthState] = useState<'checking' | 'signed-in' | 'signed-out'>('checking');
  const [sessionSummary, setSessionSummary] = useState<SessionSummary | null>(null);
  const [bankScope, setBankScope] = useState<BankScope>('ALL_AUTHORIZED');
  const [actors, setActors] = useState<ActorContext[]>([]);
  const [scenarios, setScenarios] = useState<ScenarioDescriptor[]>([]);
  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot | null>(null);
  const [activeSurface, setActiveSurface] = useState<SurfaceId>('observe');
  const [activeNavItemId, setActiveNavItemId] = useState<string>('command-center');
  const [selectedCaseId, setSelectedCaseId] = useState<string | null>(null);
  const [externalFocusCaseId, setExternalFocusCaseId] = useState<string | null>(null);
  const [fundGraph, setFundGraph] = useState<FundGraphSnapshot | null>(null);
  const [language, setLanguage] = useState<'en' | 'ta'>('en');
  const [globalSearch, setGlobalSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [busyScenario, setBusyScenario] = useState(false);
  const [sseConnected, setSseConnected] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [proactiveAnnouncement, setProactiveAnnouncement] = useState<string | null>(null);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [bankMenuOpen, setBankMenuOpen] = useState(false);
  const [intelMenuOpen, setIntelMenuOpen] = useState(false);
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const [demoOn, setDemoOn] = useState(false);
  const snapshotRef = useRef<WorkspaceSnapshot | null>(null);
  snapshotRef.current = snapshot;
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const selectedCaseIdRef = useRef<string | null>(null);

  useEffect(() => {
    selectedCaseIdRef.current = selectedCaseId;
  }, [selectedCaseId]);

  const closeHeaderMenus = () => {
    setBankMenuOpen(false);
    setIntelMenuOpen(false);
    setProfileMenuOpen(false);
  };

  // Close any open header dropdown on an outside click or Escape.
  const anyHeaderMenuOpen = bankMenuOpen || intelMenuOpen || profileMenuOpen;
  useEffect(() => {
    if (!anyHeaderMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (t && t.closest('[data-header-menu]')) return;
      setBankMenuOpen(false);
      setIntelMenuOpen(false);
      setProfileMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setBankMenuOpen(false);
        setIntelMenuOpen(false);
        setProfileMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [anyHeaderMenuOpen]);

  const loadSnapshot = useCallback(
    async (targetActorId: string, targetBankScope: BankScope) => {
      try {
        const snap = await vyzeApi.getSnapshot(targetActorId, targetBankScope);
        setSnapshot(snap);
        setErrorBanner(null);

        const prevCaseId = selectedCaseIdRef.current;
        const nextCaseId =
          snap.cases.find((c) => c.id === prevCaseId)?.id ??
          snap.cases[0]?.id ??
          null;
        setSelectedCaseId(nextCaseId);

        if (nextCaseId) {
          try {
            const g = await vyzeApi.getFundGraph(nextCaseId, targetActorId);
            setFundGraph(g);
          } catch {
            setFundGraph(null);
          }
        } else {
          setFundGraph(null);
        }
      } catch (err) {
        setErrorBanner(
          err instanceof Error ? err.message : 'Unable to reach VYZE Command server.'
        );
      } finally {
        setLoading(false);
      }
    },
    []
  );

  // Session bootstrap: resume the server session, or (local emulator only) sign in the default
  // demo persona; otherwise show the sign-in panel.
  useEffect(() => {
    const off = vyzeApi.onSignInRequired(() => {
      setAuthState('signed-out');
      setLoading(false);
    });
    void vyzeApi
      .ensureSession('')
      .then((id) => {
        setActorId(id);
        setAuthState('signed-in');
      })
      .catch((err) => {
        if (!(err instanceof ApiError && err.code === 'SIGN_IN_REQUIRED')) {
          setErrorBanner(err instanceof Error ? err.message : 'Unable to reach VYZE Command server.');
        }
        setLoading(false);
      });
    return off;
  }, []);

  useEffect(() => {
    if (!actorId) return;
    // Wait for THIS actor's server session (a persona switch signs in asynchronously); reading
    // the summary earlier returned the previous user's memberships.
    void vyzeApi
      .ensureSession(actorId)
      .then(() => vyzeApi.getSessionSummary())
      .then(setSessionSummary)
      .catch(() => setSessionSummary(null));
  }, [actorId]);

  useEffect(() => {
    if (!actorId) return;
    void vyzeApi
      .getActorsAndScenarios(actorId)
      .then((res) => {
        setActors(res.actors);
        setScenarios(res.scenarios);
      })
      .catch(() => {
        // handled via snapshot error
      });
  }, [actorId]);

  // Keyboard shortcut Esc closes header menus / mobile drawer
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        if (searchInputRef.current) {
          e.preventDefault();
          searchInputRef.current.focus();
        }
      } else if (e.key === 'Escape') {
        closeHeaderMenus();
        setMobileNavOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Load backend-scoped snapshot when actorId or bankScope changes
  useEffect(() => {
    if (!actorId) return;
    void loadSnapshot(actorId, bankScope);
  }, [actorId, bankScope, loadSnapshot]);

  // Tenant-scoped SSE live event stream
  const bankScopeRef = useRef<BankScope>(bankScope);
  useEffect(() => {
    bankScopeRef.current = bankScope;
  }, [bankScope]);

  useEffect(() => {
    // The stream authenticates via the server-issued session cookie (no actor id in the URL).
    if (!actorId) return;
    let cancelled = false;
    let es: EventSource | null = null;
    let retryTimer: number | null = null;

    const connect = (forceReauth: boolean) => {
      if (forceReauth) vyzeApi.invalidateSession();
      void vyzeApi
        .ensureSession(actorId)
        .then(() => {
          if (cancelled) return;
          es = new EventSource('/api/stream');
          attach(es);
        })
        .catch(() => {
          setSseConnected(false);
          if (!cancelled) retryTimer = window.setTimeout(() => connect(true), 5000);
        });
    };

    const attach = (es: EventSource) => {
    es.onopen = () => setSseConnected(true);
    es.onerror = () => {
      setSseConnected(false);
      // EventSource does not retry after an HTTP error (e.g. 401 once the dev server restarts and
      // rotates its session secret). Re-sign-in and reconnect.
      if (es.readyState === EventSource.CLOSED && !cancelled) {
        retryTimer = window.setTimeout(() => connect(true), 3000);
      }
    };

    const handleRefresh = () => {
      void loadSnapshot(actorId, bankScopeRef.current);
    };
    es.addEventListener('connected', () => setSseConnected(true));
    es.addEventListener('snapshot:refresh', handleRefresh);
    es.addEventListener('case:updated', handleRefresh);
    es.addEventListener('action:updated', handleRefresh);
    es.addEventListener('receipt:created', handleRefresh);
    es.addEventListener('customer:updated', handleRefresh);
    es.addEventListener('document:analyzed', handleRefresh);
    es.addEventListener('policy:updated', handleRefresh);
    es.addEventListener('stress:update', (ev) => {
      try {
        const stressRun = JSON.parse((ev as MessageEvent).data);
        setSnapshot((prev) => (prev ? { ...prev, stressRun } : prev));
      } catch {
        // ignore parse error
      }
    });
    };

    connect(false);

    return () => {
      cancelled = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      es?.close();
      setSseConnected(false);
    };
  }, [actorId, loadSnapshot]);

  // Tenant isolation rule: wipe cached case, fund graph & bankScope immediately on operator switch
  const handleSwitchActor = (nextActorId: string) => {
    closeHeaderMenus();
    setSelectedCaseId(null);
    setExternalFocusCaseId(null);
    setFundGraph(null);
    setBankScope('ALL_AUTHORIZED');
    setSnapshot(null);
    setLoading(true);
    setActorId(nextActorId);
  };

  // A user with several memberships asks the server to switch; the server validates ownership.
  const handleSelectMembership = async (membershipId: string, role?: ActorContext['role']) => {
    closeHeaderMenus();
    try {
      const summary = await vyzeApi.selectMembership(membershipId, role);
      setSessionSummary(summary);
      setSelectedCaseId(null);
      setExternalFocusCaseId(null);
      setFundGraph(null);
      setBankScope('ALL_AUTHORIZED');
      setSnapshot(null);
      setLoading(true);
      await loadSnapshot(summary.actor.actorId, 'ALL_AUTHORIZED');
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to switch membership.');
    }
  };

  const handleSignOut = async () => {
    closeHeaderMenus();
    await vyzeApi.signOut();
    setSnapshot(null);
    setSessionSummary(null);
    setActorId('');
    setAuthState('signed-out');
    setLoading(false);
  };

  const handleSignedIn = (summary: SessionSummary) => {
    setErrorBanner(null);
    setSessionSummary(summary);
    setAuthState('signed-in');
    setLoading(true);
    setActorId(summary.actor.actorId);
  };

  const handleSelectBankScope = (nextScope: BankScope) => {
    closeHeaderMenus();
    setBankScope(nextScope);
  };

  const navigateTo = (surface: SurfaceId, navId: string, sectionId?: string) => {
    setActiveSurface(surface);
    setActiveNavItemId(navId);
    setMobileNavOpen(false);
    closeHeaderMenus();
    if (sectionId && navId !== 'command-center') {
      window.setTimeout(() => {
        const el = document.getElementById(sectionId);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } else {
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }
      }, 60);
    } else {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const activeCase: CaseRecord | null =
    snapshot?.cases.find((c) => c.id === selectedCaseId) ??
    snapshot?.cases[0] ??
    null;

  const handleSelectCase = async (caseId: string) => {
    setSelectedCaseId(caseId);
    try {
      const g = await vyzeApi.getFundGraph(caseId, actorId);
      setFundGraph(g);
    } catch {
      setFundGraph(null);
    }
  };

  const handleRunScenario = async (scenarioId: string) => {
    closeHeaderMenus();
    setBusyScenario(true);
    setErrorBanner(null);
    setBankScope('ALL_AUTHORIZED');
    try {
      const res = await vyzeApi.runScenario(scenarioId, actorId);
      setSnapshot(res.snapshot);
      const firstCase = res.snapshot.cases[0] ?? null;
      setSelectedCaseId(firstCase?.id ?? null);
      if (firstCase) {
        const g = await vyzeApi.getFundGraph(firstCase.id, actorId);
        setFundGraph(g);
      } else {
        setFundGraph(null);
      }
      if (res.snapshot.alerts[0] && scenarioId !== 'SC-11') {
        setProactiveAnnouncement(res.snapshot.alerts[0].summary);
      }
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Scenario execution failed.');
    } finally {
      setBusyScenario(false);
    }
  };

  const handleStartStressRun = async (simulateCrash: boolean) => {
    try {
      const res = await vyzeApi.startStressRun(simulateCrash, actorId);
      setSnapshot((prev) => (prev ? { ...prev, stressRun: res.stressRun } : prev));
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to start stress run.');
    }
  };

  const handleResumeStressRun = async () => {
    try {
      const res = await vyzeApi.resumeStressRun(actorId);
      setSnapshot((prev) => (prev ? { ...prev, stressRun: res.stressRun } : prev));
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to resume stress run.');
    }
  };

  const handleRunInvestigation = async (caseId: string) => {
    const res = await vyzeApi.runFullInvestigation(caseId, actorId);
    setSnapshot(res.snapshot);
  };

  const handleTransitionCase = async (
    caseId: string,
    status: CaseRecord['status'],
    reopenReason?: string
  ) => {
    const res = await vyzeApi.transitionCaseStatus(caseId, status, actorId, reopenReason);
    setSnapshot(res.snapshot);
  };

  const handleProposeAction = async (payload: {
    caseId: string;
    actionType: ActionType;
    targetTransactionId?: string;
    rationale: string;
  }) => {
    const res = await vyzeApi.proposeAction(payload, actorId);
    setSnapshot(res.snapshot);
  };

  const handleApproveAction = async (actionId: string, revision: number) => {
    const res = await vyzeApi.approveAction(actionId, revision, actorId);
    setSnapshot(res.snapshot);
  };

  const handleRejectAction = async (actionId: string) => {
    const res = await vyzeApi.rejectAction(actionId, actorId);
    setSnapshot(res.snapshot);
  };

  const handleExecuteAction = async (actionId: string) => {
    const res = await vyzeApi.executeAction(actionId, actorId);
    setSnapshot(res.snapshot);
    return { idempotentReplay: res.idempotentReplay };
  };

  const handleSendCustomerContact = async (
    caseId: string,
    channel: 'SMS_SANDBOX' | 'WHATSAPP_SANDBOX' | 'EMAIL_SANDBOX',
    text: string
  ) => {
    const res = await vyzeApi.sendCustomerContact(caseId, channel, text, actorId);
    setSnapshot(res.snapshot);
  };

  const handleRecordCustomerReply = async (
    caseId: string,
    channel: 'SMS_SANDBOX' | 'WHATSAPP_SANDBOX' | 'TRUSTED_BANK_APP',
    replyText: string,
    verifiedDecision?: 'CONFIRMED_FRAUD' | 'CONFIRMED_LEGIT'
  ) => {
    const res = await vyzeApi.recordCustomerReply(
      caseId,
      channel,
      replyText,
      actorId,
      verifiedDecision
    );
    setSnapshot(res.snapshot);
  };

  const handleUploadDocument = async (caseId: string, file: File) => {
    const res = await vyzeApi.uploadAndAnalyzeDocument(caseId, file, actorId);
    setSnapshot(res.snapshot);
  };

  const handleAnalyzeSampleDocument = async (caseId: string) => {
    const res = await vyzeApi.analyzeSampleDocument(caseId, actorId);
    setSnapshot(res.snapshot);
  };

  const handleAskDocument = async (docId: string, question: string) => {
    const res = await vyzeApi.askDocumentQuestion(docId, question, actorId);
    setSnapshot((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        documents: prev.documents.map((d) => (d.id === docId ? res.document : d)),
      };
    });
  };

  const handleUpdatePolicy = async (patch: Partial<TenantRiskPolicy>) => {
    const res = await vyzeApi.updatePolicy(patch, actorId);
    setSnapshot(res.snapshot);
  };

  const handleVoiceCommand = async (utterance: string, speakReply: boolean) => {
    const res = await vyzeApi.sendVoiceCommand(
      {
        utterance,
        language,
        caseId: activeCase?.id,
        speakReply,
      },
      actorId
    );
    setSnapshot(res.snapshot);
    if (res.focusCaseId) {
      setSelectedCaseId(res.focusCaseId);
      setExternalFocusCaseId(res.focusCaseId);
    }
    if (res.targetSurface) {
      setActiveSurface(res.targetSurface);
      setActiveNavItemId(
        res.targetSurface === 'observe'
          ? 'command-center'
          : res.targetSurface === 'investigate'
            ? 'investigation-room'
            : res.targetSurface === 'respond'
              ? 'action-desk'
              : 'admin-console'
      );
    }
    return {
      intent: res.intent,
      spokenReply: res.spokenReply,
      focusTransactionId: res.focusTransactionId,
      focusCaseId: res.focusCaseId,
      proposalCreatedId: res.proposalCreatedId,
      audioWavBase64: res.audioWavBase64,
    };
  };

  const pendingActionsCount = snapshot
    ? snapshot.actions.filter(
        (a) =>
          a.status === 'APPROVAL_REQUIRED' ||
          a.status === 'APPROVED' ||
          a.status === 'PROPOSED'
      ).length
    : 0;

  const activeBankSelectorLabel = (() => {
    if (!snapshot) return 'Vaigai Bank';
    if (snapshot.authorizedBanks.length > 1) {
      if (bankScope === 'ALL_AUTHORIZED') {
        return `Multi-tenant · All ${snapshot.authorizedBanks.length} banks`;
      }
      return BANK_DISPLAY_NAMES[bankScope];
    }
    return snapshot.actor.bankName;
  })();

  const profileRoleTitle = getRoleProfileLabel(snapshot?.actor.role);
  const profileAvatarBadge = getRoleAvatarBadge(snapshot?.actor.role);

  return (
    <div className="min-h-screen vyze-light-canvas text-[#102B50] flex">
      {/* Mobile / Tablet Drawer Scrim */}
      {mobileNavOpen && (
        <div
          aria-hidden="true"
          onClick={() => setMobileNavOpen(false)}
          className="fixed inset-0 z-30 bg-[#102B50]/30 backdrop-blur-[1px] xl:hidden"
        />
      )}

      {/* Left Sidebar Navigation (Persistent >=1280px, Collapsible Drawer on Tablet/Mobile) */}
      <aside
        aria-label="Primary workspace navigation"
        className={`fixed inset-y-0 left-0 z-40 w-[236px] bg-white border-r border-[#E2EAF4] flex flex-col transition-transform duration-200 xl:translate-x-0 ${
          mobileNavOpen ? 'translate-x-0 shadow-xl' : '-translate-x-full'
        }`}
      >
        <div className="flex flex-col h-full overflow-y-auto px-3 py-3.5">
          {/* ALPHA VYZE Identity Lockup */}
          <div className="flex items-center justify-between gap-2 px-1.5 pb-3.5 mb-3 border-b border-[#EDF2F9]">
            <button
              type="button"
              onClick={() => navigateTo('observe', 'command-center')}
              className="flex items-center gap-2.5 text-left min-w-0"
            >
              <svg viewBox="0 0 36 32" className="w-7 h-6 shrink-0" aria-hidden="true">
                <path d="M2 29 L13.5 3 L19 3 L8.5 29 Z" fill="#E53945" />
                <path
                  d="M15.5 3 L21.2 3 L32.5 29 L26.2 29 L18.2 10 L13.2 22 L20.2 22 L22.5 26.5 L11.5 26.5 Z"
                  fill="#1769E0"
                />
              </svg>
              <div className="min-w-0">
                <div className="text-[14px] font-semibold tracking-tight text-[#102B50] leading-none whitespace-nowrap">
                  ALPHA VYZE
                </div>
                <div className="font-mono text-[9.5px] font-medium tracking-[0.08em] text-[#64748B] mt-1 whitespace-nowrap">
                  VYZE Command
                </div>
              </div>
            </button>

            <button
              type="button"
              onClick={() => setMobileNavOpen(false)}
              aria-label="Close navigation drawer"
              className="xl:hidden p-1.5 text-[#64748B] hover:text-[#102B50]"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          {/* Structured 4-Group Navigation */}
          <nav className="space-y-4 flex-1">
            {SIDEBAR_GROUPS.map((group) => (
              <div key={group.title}>
                <div className="px-2 mb-1 text-[10px] font-semibold tracking-[0.08em] text-[#94A3B8]">
                  {group.title}
                </div>
                <div className="space-y-0.5">
                  {group.items.map((item) => {
                    const Icon = item.icon;
                    const highlighted = activeNavItemId === item.id;

                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => navigateTo(item.surface, item.id, item.sectionId)}
                        className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg text-[12.5px] whitespace-nowrap transition-colors ${
                          highlighted
                            ? 'bg-[#EFF5FF] text-[#1769E0] font-semibold'
                            : 'text-[#475569] hover:text-[#102B50] hover:bg-[#F4F7FC] font-medium'
                        }`}
                      >
                        <span className="flex items-center gap-2.5 min-w-0">
                          <Icon
                            className={`w-4 h-4 shrink-0 ${
                              highlighted ? 'text-[#1769E0]' : 'text-[#94A3B8]'
                            }`}
                            aria-hidden="true"
                          />
                          <span className="truncate">{item.label}</span>
                        </span>

                        {item.id === 'action-desk' && pendingActionsCount > 0 && (
                          <span className="font-mono text-[10px] font-semibold text-white bg-[#E53945] min-w-[18px] h-[18px] px-1 rounded-full inline-flex items-center justify-center shrink-0 tabular-nums">
                            {pendingActionsCount}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </nav>
        </div>
      </aside>

      {/* Main Workspace Column */}
      <div className="flex-1 xl:pl-[236px] flex flex-col min-w-0 min-h-screen">
        {/* SECTION A: COMPACT APPLICATION HEADER */}
        <header className="sticky top-0 z-20 h-14 px-3 sm:px-5 border-b border-[#E2EAF4] bg-white/95 backdrop-blur-md flex items-center justify-between gap-2 sm:gap-3">
          {/* Left: Drawer Button + Brand (<xl) + Bank Scope Selector + Multi-Bank Scenario Selector + LIVE Indicator */}
          <div className="flex items-center gap-1.5 sm:gap-2 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation menu"
              className="xl:hidden p-1.5 -ml-1 rounded-lg text-[#475569] hover:text-[#102B50] hover:bg-[#F4F7FC] shrink-0"
            >
              <Menu className="w-5 h-5" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={() => navigateTo('observe', 'command-center')}
              className="xl:hidden flex items-center gap-1.5 shrink-0"
              aria-label="ALPHA VYZE Command Center"
            >
              <svg viewBox="0 0 36 32" className="w-6 h-5 shrink-0" aria-hidden="true">
                <path d="M2 29 L13.5 3 L19 3 L8.5 29 Z" fill="#E53945" />
                <path
                  d="M15.5 3 L21.2 3 L32.5 29 L26.2 29 L18.2 10 L13.2 22 L20.2 22 L22.5 26.5 L11.5 26.5 Z"
                  fill="#1769E0"
                />
              </svg>
              <span className="hidden lg:inline text-xs font-semibold text-[#102B50] whitespace-nowrap">
                ALPHA VYZE
              </span>
            </button>

            {/* Live Demo autopilot */}
            <button
              type="button"
              data-testid="live-demo-button"
              onClick={() => {
                if (!document.fullscreenElement) void document.documentElement.requestFullscreen?.().catch(() => undefined);
                closeHeaderMenus();
                setDemoOn(true);
              }}
              disabled={demoOn || authState !== 'signed-in'}
              title="Run the 3-minute guided live demo (two scenarios, voice narration)"
              className="inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-[#E53945] to-[#F97316] px-2.5 py-1.5 text-xs font-semibold text-white shadow-sm whitespace-nowrap hover:brightness-110 disabled:opacity-60"
            >
              <span className="relative flex h-2 w-2">
                <span className="absolute inset-0 animate-ping rounded-full bg-white/80" />
                <span className="relative h-2 w-2 rounded-full bg-white" />
              </span>
              Live Demo
            </button>

            {/* Bank Scope & Workspace Selector */}
            <div data-header-menu className="relative">
              <button
                type="button"
                data-testid="bank-workspace-selector"
                onClick={() => {
                  setBankMenuOpen((v) => !v);
                  setIntelMenuOpen(false);
                  setProfileMenuOpen(false);
                }}
                className="inline-flex items-center gap-1.5 px-2 sm:px-2.5 py-1.5 rounded-lg bg-[#F4F7FC] hover:bg-[#EAF1FC] border border-[#E2EAF4] text-xs font-medium text-[#102B50] whitespace-nowrap transition-colors"
              >
                <span className="w-5 h-5 rounded-md bg-[#1769E0] text-white inline-flex items-center justify-center shrink-0">
                  <Building2 className="w-3 h-3" aria-hidden="true" />
                </span>
                <span className="max-w-[94px] sm:max-w-[172px] lg:max-w-none truncate">
                  {activeBankSelectorLabel}
                </span>
                <ChevronDown className="w-3.5 h-3.5 text-[#64748B]" aria-hidden="true" />
              </button>

              {bankMenuOpen && (
                <div className="absolute left-0 mt-1.5 w-72 bg-white border border-[#E2EAF4] rounded-xl shadow-lg py-1.5 z-50">
                  <div className="px-3 py-1 text-[10px] font-semibold tracking-wider text-[#94A3B8]">
                    AUTHORIZED BANK DATA SCOPE
                  </div>

                  {snapshot && snapshot.authorizedBanks.length > 1 ? (
                    <>
                      <button
                        type="button"
                        data-testid="bank-scope-ALL_AUTHORIZED"
                        onClick={() => handleSelectBankScope('ALL_AUTHORIZED')}
                        className={`w-full text-left px-3 py-2 text-xs hover:bg-[#F4F7FC] flex items-center justify-between gap-2 ${
                          bankScope === 'ALL_AUTHORIZED'
                            ? 'bg-[#EFF5FF] text-[#1769E0] font-semibold'
                            : 'text-[#102B50]'
                        }`}
                      >
                        <div>
                          <div>Multi-tenant · All banks</div>
                          <div className="text-[11px] text-[#64748B] font-normal">
                            Vaigai, Konkan &amp; Nandi (10,000 txns)
                          </div>
                        </div>
                        {bankScope === 'ALL_AUTHORIZED' && (
                          <Check className="w-3.5 h-3.5 text-[#1769E0] shrink-0" aria-hidden="true" />
                        )}
                      </button>

                      {snapshot.authorizedBanks.map((tid) => (
                        <button
                          key={tid}
                          type="button"
                          data-testid={`bank-scope-${tid}`}
                          onClick={() => handleSelectBankScope(tid)}
                          className={`w-full text-left px-3 py-1.5 text-xs hover:bg-[#F4F7FC] flex items-center justify-between gap-2 ${
                            bankScope === tid
                              ? 'bg-[#EFF5FF] text-[#1769E0] font-semibold'
                              : 'text-[#102B50]'
                          }`}
                        >
                          <span>{BANK_DISPLAY_NAMES[tid]}</span>
                          {bankScope === tid && (
                            <Check className="w-3.5 h-3.5 text-[#1769E0] shrink-0" aria-hidden="true" />
                          )}
                        </button>
                      ))}
                    </>
                  ) : (
                    <div className="px-3 py-2 text-xs bg-[#EFF5FF]/60 text-[#102B50]">
                      <div className="font-semibold text-[#1769E0]">
                        {snapshot?.actor.bankName ?? 'Vaigai Bank'}
                      </div>
                      <div className="text-[11px] text-[#64748B] mt-0.5">
                        {snapshot?.scenarioTier === 'P0'
                          ? 'P0 single-bank scope · Switch to P1 for 3-bank intelligence'
                          : 'Single-institution tenant isolation enforced (403)'}
                      </div>
                    </div>
                  )}

                  {actors.length > 0 && (
                    <div className="mt-1.5 pt-1.5 border-t border-[#EDF2F9]">
                      <div className="px-3 py-1 text-[10px] font-semibold tracking-wider text-[#94A3B8]">
                        ASSIGNED OPERATOR TENANT
                      </div>
                      {actors.map((a) => (
                        <button
                          key={a.actorId}
                          type="button"
                          data-testid={`switch-actor-${a.actorId}`}
                          onClick={() => handleSwitchActor(a.actorId)}
                          className={`w-full text-left px-3 py-1.5 text-xs hover:bg-[#F4F7FC] flex items-center justify-between gap-2 ${
                            a.actorId === actorId
                              ? 'bg-[#EFF5FF] text-[#1769E0] font-semibold'
                              : 'text-[#102B50]'
                          }`}
                        >
                          <span className="min-w-0">
                            <span className="block truncate">{a.bankName}</span>
                            <span className="block text-[10.5px] text-[#64748B] font-normal">
                              {getRoleProfileLabel(a.role)}
                            </span>
                          </span>
                          {a.actorId === actorId && (
                            <span className="font-mono text-[10px] text-[#1769E0]">ACTIVE</span>
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Multi-Bank Intelligence / Scenario Selector (P0 vs P1) */}
            <div data-header-menu className="relative hidden md:block">
              <button
                type="button"
                data-testid="scenario-selector"
                disabled={busyScenario}
                onClick={() => {
                  setIntelMenuOpen((v) => !v);
                  setBankMenuOpen(false);
                  setProfileMenuOpen(false);
                }}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white hover:bg-[#F4F7FC] border border-[#E2EAF4] text-xs font-medium text-[#102B50] whitespace-nowrap transition-colors"
              >
                <Globe2 className="w-3.5 h-3.5 text-[#1769E0]" aria-hidden="true" />
                <span className="xl:hidden">
                  {snapshot?.scenarioTier === 'P1' ? 'P1 · 3 Banks' : 'P0 · Vaigai'}
                </span>
                <span className="hidden xl:inline">
                  {snapshot?.scenarioTier === 'P1'
                    ? 'Multi-Bank Intelligence · P1 (3 Banks)'
                    : 'Single-Bank Scope · P0 (Vaigai)'}
                </span>
                <ChevronDown className="w-3.5 h-3.5 text-[#64748B]" aria-hidden="true" />
              </button>

              {intelMenuOpen && (
                <div className="absolute left-0 mt-1.5 w-72 bg-white border border-[#E2EAF4] rounded-xl shadow-lg py-1.5 z-50">
                  <div className="px-3 py-1 text-[10px] font-semibold tracking-wider text-[#94A3B8]">
                    INTELLIGENCE SCENARIO TIER
                  </div>
                  <button
                    type="button"
                    data-testid="scenario-option-p0"
                    onClick={() => void handleRunScenario('velora-p0-flagship')}
                    className={`w-full text-left px-3 py-2 text-xs hover:bg-[#F4F7FC] ${
                      snapshot?.scenarioTier !== 'P1' ? 'bg-[#EFF5FF] text-[#1769E0]' : 'text-[#102B50]'
                    }`}
                  >
                    <div className="font-semibold">P0 · Vaigai Single-Bank Fixture</div>
                    <div className="text-[11px] text-[#64748B] mt-0.5">
                      200 financial txns + 16 aux events · Vaigai Bank only
                    </div>
                  </button>
                  <button
                    type="button"
                    data-testid="scenario-option-p1"
                    onClick={() => void handleRunScenario('cross-bank-10k')}
                    className={`w-full text-left px-3 py-2 text-xs hover:bg-[#F4F7FC] ${
                      snapshot?.scenarioTier === 'P1' ? 'bg-[#EFF5FF] text-[#1769E0]' : 'text-[#102B50]'
                    }`}
                  >
                    <div className="font-semibold">P1 · Multi-Bank Intelligence</div>
                    <div className="text-[11px] text-[#64748B] mt-0.5">
                      10,000 synthetic txns · Vaigai, Konkan &amp; Nandi
                    </div>
                  </button>
                </div>
              )}
            </div>

            {/* Green LIVE Connection Indicator + Optional Compact Real Event-Rate Pill */}
            <span
              data-testid="live-connection-indicator"
              className={`inline-flex items-center gap-1 sm:gap-1.5 px-2 sm:px-2.5 py-1 rounded-full border text-[10.5px] sm:text-[11px] font-medium whitespace-nowrap shrink-0 ${
                sseConnected
                  ? 'bg-[#ECFDF5] border-[#B7EBCD] text-[#10A66A]'
                  : 'bg-[#FFF8EB] border-[#F5DAA6] text-[#B45309]'
              }`}
            >
              <span
                className={`w-2 h-2 rounded-full ${
                  sseConnected ? 'bg-[#10A66A]' : 'bg-[#E5A12B]'
                }`}
              />
              <span>{sseConnected ? 'LIVE' : 'SYNCING'}</span>
              {snapshot && (
                <span className="hidden lg:inline font-mono text-[10px] text-[#059669] pl-1 border-l border-[#B7EBCD]">
                  {snapshot.stressRun.status === 'RUNNING'
                    ? `${snapshot.stressRun.eventsPerSec.toLocaleString('en-IN')} ev/s`
                    : `${snapshot.clocks.detectionMs} ms`}
                </span>
              )}
            </span>
          </div>

          {/* Dedicated Transactions-Page Search ONLY (Never rendered on Command Center) */}
          {false && activeSurface === 'observe' && activeNavItemId === 'transactions' && (
            <form
              onSubmit={(e) => e.preventDefault()}
              className="hidden lg:flex flex-1 max-w-xs xl:max-w-sm relative items-center"
            >
              <Search
                className="w-3.5 h-3.5 text-[#94A3B8] absolute left-3 pointer-events-none"
                aria-hidden="true"
              />
              <input
                ref={searchInputRef}
                type="text"
                value={globalSearch}
                onChange={(e) => setGlobalSearch(e.target.value)}
                placeholder="Filter ledger transactions..."
                className="w-full bg-[#F4F7FC] hover:bg-[#EEF4FC] focus:bg-white border border-[#E2EAF4] focus:border-[#1769E0] rounded-lg pl-9 pr-11 py-1.5 text-xs text-[#102B50] placeholder:text-[#94A3B8] focus:outline-none transition-colors"
              />
              <span className="absolute right-2.5 text-[10px] font-mono text-[#94A3B8] bg-white border border-[#E2EAF4] rounded px-1 py-0.25 pointer-events-none">
                ⌘K
              </span>
            </form>
          )}

          {/* Right: Notification Indicator + FRAUD ANALYST Profile */}
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <button
              type="button"
              aria-label={`Triggered alerts (${snapshot?.alerts.length ?? 0})`}
              onClick={() => {
                const topCase = snapshot?.cases[0];
                if (topCase) setExternalFocusCaseId(topCase.id);
                if (activeSurface !== 'observe' || activeNavItemId !== 'command-center') {
                  navigateTo('observe', 'command-center');
                }
              }}
              className="relative p-2 rounded-lg text-[#475569] hover:text-[#102B50] hover:bg-[#F4F7FC] transition-colors"
            >
              <Bell className="w-[18px] h-[18px]" aria-hidden="true" />
              {(snapshot?.alerts.length ?? 0) > 0 && (
                <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-[#E53945] ring-2 ring-white" />
              )}
            </button>

            <div data-header-menu className="relative">
              <button
                type="button"
                data-testid="analyst-profile-button"
                onClick={() => {
                  setProfileMenuOpen((v) => !v);
                  setBankMenuOpen(false);
                  setIntelMenuOpen(false);
                }}
                className="flex items-center gap-2 pl-1 pr-2 py-1 rounded-lg hover:bg-[#F4F7FC] transition-colors"
              >
                <span className="w-7 h-7 rounded-full bg-[#1769E0] text-white font-mono text-[11px] font-semibold inline-flex items-center justify-center shrink-0">
                  {profileAvatarBadge}
                </span>
                <span className="hidden sm:block text-left leading-tight">
                  <span
                    data-testid="analyst-profile-role"
                    className="block text-[11.5px] font-semibold tracking-wide text-[#102B50] whitespace-nowrap"
                  >
                    {profileRoleTitle}
                  </span>
                  <span
                    data-testid="analyst-profile-workspace"
                    className="block text-[10.5px] text-[#64748B] whitespace-nowrap"
                  >
                    {snapshot?.actor.bankName ?? 'Vaigai Bank'}
                  </span>
                </span>
                <ChevronDown className="w-3.5 h-3.5 text-[#64748B] hidden sm:block" aria-hidden="true" />
              </button>

              {profileMenuOpen && authState === 'signed-in' && (
                <div className="absolute right-0 mt-1.5 w-64 bg-white border border-[#E2EAF4] rounded-xl shadow-lg py-1.5 z-50">
                  <div className="px-3 py-1 text-[10px] font-semibold tracking-wider text-[#94A3B8]">
                    OPERATOR ROLE &amp; WORKSPACE
                  </div>
                  {actors.map((a) => (
                    <button
                      key={a.actorId}
                      type="button"
                      onClick={() => handleSwitchActor(a.actorId)}
                      className={`w-full text-left px-3 py-2 text-xs hover:bg-[#F4F7FC] flex items-center justify-between gap-2 ${
                        a.actorId === actorId
                          ? 'bg-[#EFF5FF] text-[#1769E0] font-semibold'
                          : 'text-[#102B50]'
                      }`}
                    >
                      <span className="min-w-0">
                        <span className="block truncate">{getRoleProfileLabel(a.role)}</span>
                        <span className="block text-[11px] text-[#64748B] font-normal">
                          {a.bankName}
                        </span>
                      </span>
                      {a.actorId === actorId && (
                        <span className="font-mono text-[10px] text-[#1769E0]">ON</span>
                      )}
                    </button>
                  ))}
                  {sessionSummary && sessionSummary.memberships.length > 1 && (
                    <div className="mt-1.5 pt-1.5 border-t border-[#EDF2F9]">
                      <div className="px-3 py-1 text-[10px] font-semibold tracking-wider text-[#94A3B8]">
                        YOUR MEMBERSHIPS
                      </div>
                      {sessionSummary.memberships.map((m) => (
                        <button
                          key={`${m.membershipId}:${m.role}`}
                          type="button"
                          data-testid={`membership-${m.membershipId}-${m.role}`}
                          onClick={() => void handleSelectMembership(m.membershipId, m.role)}
                          className={`w-full text-left px-3 py-2 text-xs hover:bg-[#F4F7FC] flex items-center justify-between gap-2 ${
                            m.active ? 'bg-[#EFF5FF] text-[#1769E0] font-semibold' : 'text-[#102B50]'
                          }`}
                        >
                          <span className="min-w-0">
                            <span className="block truncate">{getRoleProfileLabel(m.role)}</span>
                            <span className="block text-[11px] text-[#64748B] font-normal">{m.bankName}</span>
                          </span>
                          {m.active && <span className="font-mono text-[10px] text-[#1769E0]">ON</span>}
                        </button>
                      ))}
                    </div>
                  )}
                  <div className="mt-1.5 pt-1.5 border-t border-[#EDF2F9]">
                    {sessionSummary && (
                      <div className="px-3 py-1 text-[11px] text-[#64748B] truncate">{sessionSummary.user.email}</div>
                    )}
                    <button
                      type="button"
                      data-testid="sign-out"
                      onClick={() => void handleSignOut()}
                      className="w-full text-left px-3 py-2 text-xs text-[#102B50] hover:bg-[#F4F7FC]"
                    >
                      Sign out
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </header>

        {/* Mobile/Tablet Compact Scenario Switch Bar (below md where header selector hides) */}
        <div className="md:hidden px-3 py-2 border-b border-[#E2EAF4] bg-white flex items-center justify-between gap-2">
          <span className="text-[11px] font-medium text-[#64748B]">Intelligence Scope</span>
          <div className="flex items-center p-0.5 bg-[#F4F7FC] border border-[#E2EAF4] rounded-lg">
            <button
              type="button"
              disabled={busyScenario}
              onClick={() => void handleRunScenario('velora-p0-flagship')}
              className={`px-2 py-0.5 text-[11px] font-medium rounded-md ${
                snapshot?.scenarioTier !== 'P1'
                  ? 'bg-[#1769E0] text-white'
                  : 'text-[#64748B]'
              }`}
            >
              P0 · Vaigai
            </button>
            <button
              type="button"
              disabled={busyScenario}
              onClick={() => void handleRunScenario('cross-bank-10k')}
              className={`px-2 py-0.5 text-[11px] font-medium rounded-md ${
                snapshot?.scenarioTier === 'P1'
                  ? 'bg-[#1769E0] text-white'
                  : 'text-[#64748B]'
              }`}
            >
              P1 · 3 Banks
            </button>
          </div>
        </div>

        {/* Main Scrollable Content + Sticky Bottom Voice Dock */}
        <main className="flex-1 flex flex-col px-3 sm:px-5 pt-3 max-w-[1600px] w-full mx-auto">
          {errorBanner && (
            <div className="mb-3 px-4 py-2.5 rounded-xl bg-[#FEF2F3] border border-[#FAD1D5] text-xs text-[#991B1B] flex items-center justify-between gap-3">
              <span>{errorBanner}</span>
              <button
                type="button"
                onClick={() => setErrorBanner(null)}
                className="font-semibold text-[#E53945] hover:underline shrink-0"
              >
                Dismiss
              </button>
            </div>
          )}

          <div className="flex-1">
            {authState === 'signed-out' ? (
              <SignInPanel onSignedIn={handleSignedIn} />
            ) : loading || !snapshot ? (
              <div className="space-y-4">
                <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3">
                  {[0, 1, 2, 3, 4].map((n) => (
                    <div key={n} className="h-[84px] vyze-card animate-pulse bg-white/80" />
                  ))}
                </div>
                <div className="h-[460px] vyze-card animate-pulse bg-white/80" />
              </div>
            ) : (
              <>
                {activeSurface === 'observe' && (
                  <ObserveSurface
                    snapshot={snapshot}
                    scenarios={scenarios}
                    activeNavItemId={activeNavItemId}
                    bankScope={bankScope}
                    busyScenario={busyScenario}
                    globalSearch={globalSearch}
                    externalFocusCaseId={externalFocusCaseId}
                    onClearExternalFocusCaseId={() => setExternalFocusCaseId(null)}
                    onSelectBankScope={handleSelectBankScope}
                    onRunScenario={handleRunScenario}
                    onStartStressRun={handleStartStressRun}
                    onResumeStressRun={handleResumeStressRun}
                    onOpenCase={(cid, section) => {
                      void handleSelectCase(cid);
                      navigateTo(
                        'investigate',
                        section === 'inv-fund-map'
                          ? 'fund-map'
                          : section === 'case-observatory'
                            ? 'case-observatory'
                            : 'investigation-room'
                      );
                    }}
                    onBackToCommandCenter={() => navigateTo('observe', 'command-center')}
                  />
                )}

                {activeSurface === 'investigate' && (
                  <InvestigateSurface
                    snapshot={snapshot}
                    activeCase={activeCase}
                    fundGraph={fundGraph}
                    view={
                      activeNavItemId === 'case-observatory' ||
                      activeNavItemId === 'fund-map' ||
                      activeNavItemId === 'evidence-vault'
                        ? activeNavItemId
                        : 'investigation-room'
                    }
                    onSelectCase={(cid) => void handleSelectCase(cid)}
                    onOpenInvestigationRoom={(cid) => {
                      void handleSelectCase(cid);
                      navigateTo('investigate', 'investigation-room');
                    }}
                    onRunInvestigation={handleRunInvestigation}
                    onTransitionCase={handleTransitionCase}
                    onUploadDocument={handleUploadDocument}
                    onAnalyzeSampleDocument={handleAnalyzeSampleDocument}
                    onAskDocument={handleAskDocument}
                    onGoToRespond={() => navigateTo('respond', 'action-desk', 'resp-actions')}
                  />
                )}

                {activeSurface === 'respond' && (
                  <RespondSurface
                    view={activeNavItemId === 'customer-assurance' ? 'customer-assurance' : 'action-desk'}
                    snapshot={snapshot}
                    activeCase={activeCase}
                    actors={actors}
                    onSwitchActor={handleSwitchActor}
                    onProposeAction={handleProposeAction}
                    onApproveAction={handleApproveAction}
                    onRejectAction={handleRejectAction}
                    onExecuteAction={handleExecuteAction}
                    onSendCustomerContact={handleSendCustomerContact}
                    onRecordCustomerReply={handleRecordCustomerReply}
                  />
                )}

                {activeSurface === 'admin' && (
                  <AdminSurface
                    view={activeNavItemId === 'shift-reports' ? 'shift-reports' : 'admin-console'}
                    snapshot={snapshot}
                    actors={actors}
                    onSwitchActor={handleSwitchActor}
                    onUpdatePolicy={handleUpdatePolicy}
                  />
                )}
              </>
            )}
          </div>

          {/* Persistent Compact Bottom VYZE Voice Dock */}
          {demoOn && (
            <LiveDemoPilot
              onClose={() => setDemoOn(false)}
              controls={{
                navigate: (surface, navId) => navigateTo(surface, navId),
                runScenario: (id) => handleRunScenario(id),
                switchActor: (id) => handleSwitchActor(id),
                openCase: (cid) => {
                  void handleSelectCase(cid);
                  navigateTo('investigate', 'investigation-room');
                },
                selectBankScope: (scope) => handleSelectBankScope(scope),
                getSnapshot: () => snapshotRef.current,
              }}
            />
          )}
          <VoiceCommandDock
            headless
            actorId={actorId}
            activeCaseId={activeCase?.id ?? null}
            language={language}
            onLanguageChange={setLanguage}
            voiceStatus={snapshot?.voiceStatus}
            proactiveAnnouncement={proactiveAnnouncement}
            onConsumeAnnouncement={() => setProactiveAnnouncement(null)}
            onSubmitCommand={handleVoiceCommand}
            onLiveIntentAction={(payload) => {
              if (payload.focusCaseId) {
                setSelectedCaseId(payload.focusCaseId);
                setExternalFocusCaseId(payload.focusCaseId);
              }
              if (payload.refreshSnapshot) {
                void loadSnapshot(actorId, bankScopeRef.current);
              }
            }}
            aiKillSwitch={snapshot?.policy.aiKillSwitch ?? false}
          />
        </main>
      </div>
    </div>
  );
}
