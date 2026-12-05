/**
 * ALPHA VYZE — Bounded Multi-Bank Fund Map Graph (A05)
 * Strictly keyed by (bankId::opaqueAccountToken) — NEVER by masked suffix.
 * Inferred edges NEVER inflate observed or partner-attested transfer totals.
 */

import type {
  ActorContext,
  FundGraphEdge,
  FundGraphNode,
  FundGraphSnapshot,
  MoneyINR,
  ProvenanceTier,
  TenantId,
  TransactionRecord,
} from './types.ts';

export const GRAPH_MAX_HOPS = 4;
export const GRAPH_MAX_EDGES = 200;

export function makeNodeKey(
  bankId: TenantId | 'external-unknown',
  opaqueAccountToken: string
): string {
  return `${bankId}::${opaqueAccountToken}`;
}

export interface CrossBankExtraLink {
  id: string;
  evidenceId: string;
  fromBankId: TenantId | 'external-unknown';
  fromBankName: string;
  fromOpaqueToken: string;
  fromMasked: string;
  fromHolder: string;
  toBankId: TenantId | 'external-unknown';
  toBankName: string;
  toOpaqueToken: string;
  toMasked: string;
  toHolder: string;
  amount: MoneyINR;
  timestamp: string;
  channel: string;
  provenance: ProvenanceTier;
  hopIndex: number;
  note: string;
  suffixCollisionGroup?: string;
}

export function buildBoundedFundGraph(
  caseId: string,
  rootTenantId: TenantId,
  rootOpaqueToken: string,
  transactions: TransactionRecord[],
  extraCrossBankLinks: CrossBankExtraLink[] = [],
  actor?: ActorContext
): FundGraphSnapshot {
  const lawfulOversightActive = actor?.role === 'LAWFUL_OVERSIGHT';
  const nodeMap = new Map<string, FundGraphNode>();
  const edges: FundGraphEdge[] = [];

  const ensureNode = (
    bankId: TenantId | 'external-unknown',
    bankName: string,
    opaqueAccountToken: string,
    maskedLabel: string,
    holderLabel: string,
    role: FundGraphNode['role'],
    provenance: ProvenanceTier,
    hopDistance: number,
    suffixCollisionGroup?: string
  ): FundGraphNode => {
    const nodeKey = makeNodeKey(bankId, opaqueAccountToken);
    const existing = nodeMap.get(nodeKey);
    if (existing) {
      if (hopDistance < existing.hopDistance) {
        existing.hopDistance = hopDistance;
      }
      return existing;
    }
    const created: FundGraphNode = {
      nodeKey,
      bankId,
      bankName,
      opaqueAccountToken,
      maskedLabel,
      holderLabel,
      role,
      provenance,
      hopDistance,
      totalInflow: { paise: '0', currency: 'INR' },
      totalOutflow: { paise: '0', currency: 'INR' },
      suffixCollisionGroup,
    };
    nodeMap.set(nodeKey, created);
    return created;
  };

  let truncated = false;

  // 1. Add observed tenant transactions linked to the target account
  const targetTxs = transactions.filter(
    (tx) =>
      tx.tenantId === rootTenantId &&
      tx.opaqueAccountToken === rootOpaqueToken &&
      tx.category !== 'ORDINARY'
  );

  for (const tx of targetTxs) {
    if (edges.length >= GRAPH_MAX_EDGES) {
      truncated = true;
      break;
    }

    const fromNode = ensureNode(
      tx.tenantId,
      tx.bankName,
      tx.opaqueAccountToken,
      tx.maskedAccount,
      `Customer ${tx.customerId}`,
      'SOURCE',
      'OBSERVED',
      0
    );

    const isExternalUnknown = tx.counterpartyBankId === 'external-unknown';
    const destRole: FundGraphNode['role'] = isExternalUnknown
      ? 'UNKNOWN_BOUNDARY'
      : tx.counterpartyBankId === tx.tenantId
        ? 'BENEFICIARY'
        : 'MULE_SUSPECT';
    const destProv: ProvenanceTier = isExternalUnknown
      ? 'UNKNOWN_BOUNDARY'
      : tx.counterpartyBankId === tx.tenantId
        ? 'OBSERVED'
        : 'PARTNER_ATTESTED';

    const toNode = ensureNode(
      tx.counterpartyBankId,
      tx.counterpartyBankName,
      tx.counterpartyOpaqueToken,
      tx.counterpartyMasked,
      tx.counterpartyName,
      destRole,
      destProv,
      1,
      tx.counterpartyMasked.endsWith('0034') ? 'COLLISION-0034' : undefined
    );

    if (tx.paymentStatus !== 'DECLINED' && tx.paymentStatus !== 'CANCELLED') {
      fromNode.totalOutflow = {
        paise: (BigInt(fromNode.totalOutflow.paise) + BigInt(tx.amount.paise)).toString(),
        currency: 'INR',
      };
      toNode.totalInflow = {
        paise: (BigInt(toNode.totalInflow.paise) + BigInt(tx.amount.paise)).toString(),
        currency: 'INR',
      };
    }

    edges.push({
      id: `EDGE-${tx.id}`,
      evidenceId: tx.evidenceId,
      fromNodeKey: fromNode.nodeKey,
      toNodeKey: toNode.nodeKey,
      amount: tx.amount,
      timestamp: tx.timestamp,
      channel: tx.channel,
      provenance: 'OBSERVED',
      paymentStatus: tx.paymentStatus,
      hopIndex: 1,
      note: `${tx.channel} transfer (${tx.paymentStatus})`,
    });
  }

  // 2. Add bounded cross-bank / partner-attested / inferred / unknown-boundary hops
  for (const link of extraCrossBankLinks) {
    if (link.hopIndex > GRAPH_MAX_HOPS || edges.length >= GRAPH_MAX_EDGES) {
      truncated = true;
      continue;
    }

    // Tenant isolation: non-Velora internal partner legs require PARTNER_ATTESTED, INFERRED, UNKNOWN_BOUNDARY, or lawful oversight
    const isPartnerInternalOnly =
      link.fromBankId !== rootTenantId &&
      link.toBankId !== rootTenantId &&
      link.provenance === 'OBSERVED' &&
      !lawfulOversightActive;

    const effectiveProvenance: ProvenanceTier = isPartnerInternalOnly
      ? 'PARTNER_ATTESTED'
      : link.provenance;

    const fromNode = ensureNode(
      link.fromBankId,
      link.fromBankName,
      link.fromOpaqueToken,
      link.fromMasked,
      link.fromHolder,
      link.hopIndex === 1 ? 'SOURCE' : 'INTERMEDIARY',
      effectiveProvenance,
      Math.max(0, link.hopIndex - 1),
      link.suffixCollisionGroup
    );

    const toRole: FundGraphNode['role'] =
      effectiveProvenance === 'UNKNOWN_BOUNDARY'
        ? 'UNKNOWN_BOUNDARY'
        : effectiveProvenance === 'INFERRED'
          ? 'MULE_SUSPECT'
          : 'INTERMEDIARY';

    const toNode = ensureNode(
      link.toBankId,
      link.toBankName,
      link.toOpaqueToken,
      link.toMasked,
      link.toHolder,
      toRole,
      effectiveProvenance,
      link.hopIndex,
      link.toMasked.endsWith('0034') ? 'COLLISION-0034' : undefined
    );

    // Hard truth rule: INFERRED edges NEVER count toward node inflow/outflow totals
    if (effectiveProvenance !== 'INFERRED' && effectiveProvenance !== 'UNKNOWN_BOUNDARY') {
      fromNode.totalOutflow = {
        paise: (BigInt(fromNode.totalOutflow.paise) + BigInt(link.amount.paise)).toString(),
        currency: 'INR',
      };
      toNode.totalInflow = {
        paise: (BigInt(toNode.totalInflow.paise) + BigInt(link.amount.paise)).toString(),
        currency: 'INR',
      };
    }

    edges.push({
      id: link.id,
      evidenceId: link.evidenceId,
      fromNodeKey: fromNode.nodeKey,
      toNodeKey: toNode.nodeKey,
      amount: link.amount,
      timestamp: link.timestamp,
      channel: link.channel,
      provenance: effectiveProvenance,
      paymentStatus: effectiveProvenance === 'UNKNOWN_BOUNDARY' ? 'AUTHORIZED' : 'SETTLED',
      hopIndex: link.hopIndex,
      note: link.note,
    });
  }

  // Compute strict separated provenance totals (INFERRED is strictly excluded from observed & partner totals)
  let observedSum = 0n;
  let partnerSum = 0n;
  let inferredSum = 0n;
  let unknownBoundaryCount = 0;

  for (const edge of edges) {
    if (edge.paymentStatus === 'DECLINED' || edge.paymentStatus === 'CANCELLED') continue;
    const amt = BigInt(edge.amount.paise);
    if (edge.provenance === 'OBSERVED') {
      observedSum += amt;
    } else if (edge.provenance === 'PARTNER_ATTESTED') {
      partnerSum += amt;
    } else if (edge.provenance === 'INFERRED') {
      inferredSum += amt;
    } else if (edge.provenance === 'UNKNOWN_BOUNDARY') {
      unknownBoundaryCount += 1;
    }
  }

  for (const node of nodeMap.values()) {
    if (node.provenance === 'UNKNOWN_BOUNDARY' && unknownBoundaryCount === 0) {
      unknownBoundaryCount += 1;
    }
  }

  return {
    caseId,
    maxHops: GRAPH_MAX_HOPS,
    maxEdges: GRAPH_MAX_EDGES,
    truncated,
    nodes: Array.from(nodeMap.values()),
    edges,
    observedTotal: { paise: observedSum.toString(), currency: 'INR' },
    partnerAttestedTotal: { paise: partnerSum.toString(), currency: 'INR' },
    inferredTotal: { paise: inferredSum.toString(), currency: 'INR' },
    unknownBoundaryCount,
    lawfulOversightActive,
  };
}
