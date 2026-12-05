import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Pause,
  Play,
  Search,
  ShieldAlert,
  Smartphone,
  UserPlus,
  X,
} from 'lucide-react';
import { SYNTHETIC_BANK_LOCATIONS } from '../domain/mapGeoData';
import type {
  AuxiliaryEvent,
  TenantId,
  TransactionRecord,
  WorkspaceSnapshot,
} from '../domain/types';
import { formatINR } from '../domain/types';

export type FeedEventItem =
  | {
      kind: 'TXN';
      id: string;
      timestamp: string;
      bankName: string;
      tenantId: TenantId;
      isPartnerAttested: boolean;
      tx: TransactionRecord;
    }
  | {
      kind: 'AUX';
      id: string;
      timestamp: string;
      bankName: string;
      tenantId: TenantId;
      aux: AuxiliaryEvent;
    };

interface LiveTransactionFeedProps {
  snapshot: WorkspaceSnapshot;
  selectedId: string | null;
  selectedBankId: TenantId | null;
  globalSearch: string;
  paused: boolean;
  onTogglePause: () => void;
  onClearBankFilter: () => void;
  onSelectItem: (item: FeedEventItem) => void;
}

const ROW_HEIGHT = 76;
const OVERSCAN = 6;
const MAX_BUFFER_ITEMS = 250;

function formatTimeHMS(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function shortBankLabel(bankName: string): string {
  if (bankName.toLowerCase().includes('velora')) return 'Velora';
  if (bankName.toLowerCase().includes('northstar')) return 'Northstar';
  if (bankName.toLowerCase().includes('orbis')) return 'Orbis';
  return bankName;
}

export function LiveTransactionFeed({
  snapshot,
  selectedId,
  selectedBankId,
  globalSearch,
  paused,
  onTogglePause,
  onClearBankFilter,
  onSelectItem,
}: LiveTransactionFeedProps) {
  const [localSearch, setLocalSearch] = useState('');
  const [eventTypeFilter, setEventTypeFilter] = useState<'ALL' | 'PAYMENTS' | 'SECURITY' | 'BENEFICIARY'>('ALL');
  const [flaggedOnly, setFlaggedOnly] = useState(false);
  const [scrollTop, setScrollTop] = useState(0);
  const [containerHeight, setContainerHeight] = useState(460);
  const listRef = useRef<HTMLDivElement | null>(null);

  // Build live unified feed sorted strictly descending by event time, bounded to MAX_BUFFER_ITEMS
  const liveFeedItems = useMemo<FeedEventItem[]>(() => {
    const items: FeedEventItem[] = [];

    for (const tx of snapshot.transactions) {
      items.push({
        kind: 'TXN',
        id: tx.id,
        timestamp: tx.timestamp,
        bankName: tx.bankName,
        tenantId: tx.tenantId,
        isPartnerAttested: false,
        tx,
      });
    }

    for (const tx of snapshot.partnerFeedTransactions) {
      items.push({
        kind: 'TXN',
        id: tx.id,
        timestamp: tx.timestamp,
        bankName: tx.bankName,
        tenantId: tx.tenantId,
        isPartnerAttested: true,
        tx,
      });
    }

    for (const aux of snapshot.auxiliaryEvents) {
      items.push({
        kind: 'AUX',
        id: aux.id,
        timestamp: aux.timestamp,
        bankName: SYNTHETIC_BANK_LOCATIONS[aux.tenantId]?.label ?? 'Velora Demo Bank',
        tenantId: aux.tenantId,
        aux,
      });
    }

    items.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    return items.slice(0, MAX_BUFFER_ITEMS);
  }, [snapshot.transactions, snapshot.partnerFeedTransactions, snapshot.auxiliaryEvents]);

  // Frozen snapshot support for real Pause / Resume behavior
  const [frozenFeed, setFrozenFeed] = useState<FeedEventItem[] | null>(null);

  useEffect(() => {
    if (paused) {
      setFrozenFeed((prev) => prev ?? liveFeedItems);
    } else {
      setFrozenFeed(null);
    }
  }, [paused, liveFeedItems]);

  const activeFeed = paused && frozenFeed ? frozenFeed : liveFeedItems;
  const bufferedDelta = paused && frozenFeed ? Math.max(0, liveFeedItems.length - frozenFeed.length) : 0;

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const updateSize = () => setContainerHeight(el.clientHeight || 460);
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const searchQuery = (localSearch || globalSearch).trim().toLowerCase();

  const filteredItems = useMemo(() => {
    return activeFeed.filter((item) => {
      if (selectedBankId) {
        const matchesSource = item.tenantId === selectedBankId;
        const matchesDest =
          item.kind === 'TXN' && item.tx.counterpartyBankId === selectedBankId;
        if (!matchesSource && !matchesDest) return false;
      }

      if (eventTypeFilter === 'PAYMENTS' && item.kind !== 'TXN') return false;
      if (eventTypeFilter === 'SECURITY' && (item.kind !== 'AUX' || item.aux.group !== 'SECURITY')) {
        return false;
      }
      if (
        eventTypeFilter === 'BENEFICIARY' &&
        (item.kind !== 'AUX' || item.aux.group !== 'BENEFICIARY')
      ) {
        return false;
      }

      if (flaggedOnly) {
        if (item.kind === 'TXN' && item.tx.riskDisposition === 'ALLOW') return false;
        if (item.kind === 'AUX' && item.aux.group === 'OPERATIONAL') return false;
      }

      if (!searchQuery) return true;
      if (item.kind === 'TXN') {
        const t = item.tx;
        return (
          t.id.toLowerCase().includes(searchQuery) ||
          t.bankName.toLowerCase().includes(searchQuery) ||
          t.maskedAccount.toLowerCase().includes(searchQuery) ||
          t.counterpartyName.toLowerCase().includes(searchQuery) ||
          t.counterpartyMasked.toLowerCase().includes(searchQuery) ||
          t.channel.toLowerCase().includes(searchQuery) ||
          t.paymentStatus.toLowerCase().includes(searchQuery) ||
          t.riskDisposition.toLowerCase().includes(searchQuery) ||
          t.customerId.toLowerCase().includes(searchQuery)
        );
      }
      return (
        item.aux.id.toLowerCase().includes(searchQuery) ||
        item.aux.eventType.toLowerCase().includes(searchQuery) ||
        item.aux.summary.toLowerCase().includes(searchQuery) ||
        item.aux.accountId.toLowerCase().includes(searchQuery) ||
        item.bankName.toLowerCase().includes(searchQuery)
      );
    });
  }, [activeFeed, selectedBankId, eventTypeFilter, flaggedOnly, searchQuery]);

  // Bounded virtualization math
  const totalHeight = filteredItems.length * ROW_HEIGHT;
  const startIndex = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const visibleCount = Math.ceil(containerHeight / ROW_HEIGHT) + OVERSCAN * 2;
  const endIndex = Math.min(filteredItems.length, startIndex + visibleCount);
  const visibleSlice = filteredItems.slice(startIndex, endIndex);

  return (
    <section
      aria-label="Live Transaction Feed"
      className="vyze-card flex flex-col overflow-hidden h-full min-h-0"
    >
      {/* Feed Header */}
      <div className="px-3.5 py-3 border-b border-[#E2EAF4] bg-white space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="text-[14.5px] font-semibold text-[#102B50] leading-tight">
              Live Transaction Feed
            </h2>
            <p className="text-[11px] text-[#64748B] font-mono mt-0.5 tabular-nums">
              {filteredItems.length} shown · bounded buffer
              {bufferedDelta > 0 ? ` · +${bufferedDelta} queued` : ''}
            </p>
          </div>

          <button
            type="button"
            onClick={onTogglePause}
            aria-label={paused ? 'Resume live transaction feed' : 'Pause live transaction feed'}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-medium transition-colors shrink-0 ${
              paused
                ? 'bg-[#FFF8EB] border-[#F6D699] text-[#B45309]'
                : 'bg-[#ECFDF5] border-[#B7EBCD] text-[#10A66A] hover:bg-[#E1FAEE]'
            }`}
          >
            {paused ? (
              <>
                <Play className="w-3 h-3" aria-hidden="true" />
                Resume
              </>
            ) : (
              <>
                <Pause className="w-3 h-3" aria-hidden="true" />
                Live
              </>
            )}
          </button>
        </div>

        {/* Search Input */}
        <div className="relative">
          <Search
            className="w-3.5 h-3.5 text-[#64748B] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
            aria-hidden="true"
          />
          <input
            type="text"
            value={localSearch}
            onChange={(e) => {
              setLocalSearch(e.target.value);
              if (listRef.current) listRef.current.scrollTop = 0;
              setScrollTop(0);
            }}
            placeholder="Search ID, account, bank, payee..."
            className="w-full bg-[#F4F7FC] border border-[#E2EAF4] focus:bg-white focus:border-[#1769E0] rounded-lg pl-8 pr-7 py-1.5 text-xs text-[#102B50] placeholder:text-[#94A3B8] focus:outline-none transition-colors"
          />
          {localSearch && (
            <button
              type="button"
              onClick={() => setLocalSearch('')}
              aria-label="Clear feed search"
              className="absolute right-2 top-1/2 -translate-y-1/2 text-[#64748B] hover:text-[#102B50]"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {/* Event Type Filters + Flagged-Only Toggle */}
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex items-center gap-1 flex-wrap">
            {(
              [
                ['ALL', 'All'],
                ['PAYMENTS', 'Payments'],
                ['SECURITY', 'Security'],
                ['BENEFICIARY', 'Payee'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => {
                  setEventTypeFilter(key);
                  if (listRef.current) listRef.current.scrollTop = 0;
                  setScrollTop(0);
                }}
                className={`px-2 py-0.5 rounded-md text-[11px] font-medium transition-colors ${
                  eventTypeFilter === key
                    ? 'bg-[#1769E0] text-white'
                    : 'bg-[#F4F7FC] text-[#64748B] hover:text-[#102B50]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => {
              setFlaggedOnly((f) => !f);
              if (listRef.current) listRef.current.scrollTop = 0;
              setScrollTop(0);
            }}
            className={`px-2 py-0.5 rounded-md text-[11px] font-medium border transition-colors ${
              flaggedOnly
                ? 'bg-[#FEF2F3] border-[#F9C6CB] text-[#E53945]'
                : 'bg-white border-[#E2EAF4] text-[#64748B] hover:text-[#102B50]'
            }`}
          >
            Flagged
          </button>
        </div>

        {/* Active Bank Filter Chip from Map Click */}
        {selectedBankId && (
          <div className="flex items-center justify-between gap-2 px-2.5 py-1 rounded-lg bg-[#EFF5FF] border border-[#C6DCF9] text-[11px] text-[#1769E0]">
            <span>Bank filter: {SYNTHETIC_BANK_LOCATIONS[selectedBankId].label}</span>
            <button
              type="button"
              onClick={onClearBankFilter}
              aria-label="Clear bank filter"
              className="hover:text-[#102B50]"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>

      {/* Independently Scrollable Virtualized Event List */}
      <div
        ref={listRef}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        className="flex-1 overflow-y-auto min-h-[340px] max-h-[440px] xl:min-h-0 xl:max-h-none bg-[#FAFCFF]"
      >
        {filteredItems.length === 0 ? (
          <div className="p-6 text-center text-xs text-[#64748B]">
            No events match the active filters.
          </div>
        ) : (
          <div style={{ height: `${totalHeight}px`, position: 'relative' }}>
            <div
              style={{
                transform: `translateY(${startIndex * ROW_HEIGHT}px)`,
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
              }}
              className="divide-y divide-[#E9EFF8]"
            >
              {visibleSlice.map((item) => {
                const isSelected = selectedId === item.id;

                if (item.kind === 'TXN') {
                  const tx = item.tx;
                  const isSuspicious = tx.riskDisposition === 'HOLD_RECOMMENDED';
                  const isReview = tx.riskDisposition === 'REVIEW';

                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => onSelectItem(item)}
                      style={{ height: `${ROW_HEIGHT}px` }}
                      className={`w-full text-left px-3 py-2 flex flex-col justify-between transition-colors ${
                        isSelected
                          ? 'bg-[#EDF4FF] border-l-[3px] border-l-[#1769E0]'
                          : isSuspicious
                            ? 'bg-[#FEF6F7] hover:bg-[#FDECEF] border-l-[3px] border-l-[#E53945]'
                            : 'bg-white hover:bg-[#F6FAFF] border-l-[3px] border-l-transparent'
                      }`}
                    >
                      {/* Row 1: Timestamp · Event Type · Bank | Exact INR Amount */}
                      <div className="flex items-center justify-between gap-1.5 w-full">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="font-mono text-[10px] text-[#64748B] tabular-nums shrink-0">
                            {formatTimeHMS(tx.timestamp)}
                          </span>
                          <span className="font-mono text-[9.5px] font-medium px-1 py-0.25 rounded bg-[#F1F5FB] text-[#102B50] shrink-0">
                            {tx.channel}
                          </span>
                          <span className="text-[11px] font-medium text-[#1769E0] truncate">
                            {shortBankLabel(tx.bankName)}
                          </span>
                        </div>
                        <span
                          className={`font-mono text-[11px] font-semibold tabular-nums whitespace-nowrap shrink-0 ${
                            isSuspicious ? 'text-[#E53945]' : 'text-[#102B50]'
                          }`}
                        >
                          {formatINR(tx.amount)}
                        </span>
                      </div>

                      {/* Row 2: Masked Account -> Destination / Beneficiary */}
                      <div className="text-[11px] text-[#102B50] truncate w-full">
                        <span className="font-mono text-[#102B50]">{tx.maskedAccount}</span>
                        <span className="text-[#94A3B8] mx-1">→</span>
                        <span className="text-[#475569]">{tx.counterpartyName}</span>
                      </div>

                      {/* Row 3: Lifecycle Status & Risk Disposition */}
                      <div className="flex items-center justify-between gap-2 w-full">
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`font-mono text-[10px] font-medium ${
                              tx.paymentStatus === 'HELD'
                                ? 'text-[#1769E0]'
                                : tx.paymentStatus === 'PENDING'
                                  ? 'text-[#B45309]'
                                  : tx.paymentStatus === 'SETTLED'
                                    ? 'text-[#10A66A]'
                                    : 'text-[#64748B]'
                            }`}
                          >
                            {tx.paymentStatus}
                          </span>
                          {item.isPartnerAttested && (
                            <span className="font-mono text-[9px] text-[#10A66A] bg-[#ECFDF5] px-1 rounded">
                              PARTNER
                            </span>
                          )}
                        </div>
                        <span
                          className={`font-mono text-[10px] font-medium ${
                            isSuspicious
                              ? 'text-[#E53945]'
                              : isReview
                                ? 'text-[#B45309]'
                                : 'text-[#64748B]'
                          }`}
                        >
                          {tx.riskDisposition}
                        </span>
                      </div>
                    </button>
                  );
                }

                // Auxiliary Security / Beneficiary / Operational Event Row
                const aux = item.aux;
                const isSec = aux.group === 'SECURITY';
                const isBen = aux.group === 'BENEFICIARY';

                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onSelectItem(item)}
                    style={{ height: `${ROW_HEIGHT}px` }}
                    className={`w-full text-left px-3 py-2 flex flex-col justify-between transition-colors ${
                      isSelected
                        ? 'bg-[#EDF4FF] border-l-[3px] border-l-[#1769E0]'
                        : isSec
                          ? 'bg-[#FFFDF7] hover:bg-[#FEF8EB] border-l-[3px] border-l-[#E5A12B]'
                          : 'bg-white hover:bg-[#F6FAFF] border-l-[3px] border-l-transparent'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 w-full">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="font-mono text-[10.5px] text-[#64748B] tabular-nums shrink-0">
                          {formatTimeHMS(aux.timestamp)}
                        </span>
                        <span className="inline-flex items-center gap-1 font-mono text-[10px] font-medium px-1.5 py-0.25 rounded bg-[#F4F7FC] text-[#102B50] shrink-0">
                          {isSec ? (
                            <Smartphone className="w-2.5 h-2.5 text-[#E5A12B]" aria-hidden="true" />
                          ) : isBen ? (
                            <UserPlus className="w-2.5 h-2.5 text-[#11A6C7]" aria-hidden="true" />
                          ) : (
                            <ShieldAlert className="w-2.5 h-2.5 text-[#64748B]" aria-hidden="true" />
                          )}
                          {aux.group}
                        </span>
                        <span className="text-[11px] font-medium text-[#1769E0] truncate">
                          {shortBankLabel(item.bankName)}
                        </span>
                      </div>
                      <span className="font-mono text-[10px] text-[#64748B] shrink-0">
                        AUX
                      </span>
                    </div>

                    <div className="text-[11px] font-medium text-[#102B50] truncate w-full">
                      {aux.eventType.replace(/_/g, ' ')} · {aux.accountId}
                    </div>

                    <div className="text-[10.5px] text-[#64748B] truncate w-full">
                      {aux.summary}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
