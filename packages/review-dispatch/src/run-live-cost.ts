import {
  isSessionReceiptFinalized,
  liveSessionMatchesReceipt,
  type LiveSessionUsage,
  reconcileLiveSessionUsage,
  type RunnerSessionUsage,
  summarizeRunLiveCost,
} from '@farmslot/protocol';

export type CostPhaseName = 'Implementation' | 'Review' | 'Review fix' | 'CI fix' | 'Unattributed';

export function formatLiveCostUsd(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '$0.00';
  if (value === 0) return '$0.00';
  return value < 0.01 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`;
}

export function liveCostPhase(role: string | undefined): CostPhaseName {
  switch (role) {
    case 'primary':
    case 'dev':
    case 'fix-bug':
      return 'Implementation';
    case 'review':
      return 'Review';
    case 'review-fix':
      return 'Review fix';
    case 'ci-fix':
      return 'CI fix';
    default:
      return 'Unattributed';
  }
}

export interface ReconciledRunLiveCost {
  /** Finalized rows (plus any unfinalized rows not currently superseded by an active live entry). */
  receiptRows: readonly RunnerSessionUsage[];
  /** Active unfinalized provisional live sessions (guaranteed zero overlap with finalized receipts). */
  activeLive: readonly LiveSessionUsage[];
  liveCostUsd: number | null;
  liveSessionCount: number;
  pricedLiveCount: number;
  unpricedLiveCount: number;
  unavailableLiveCount: number;
  allLocalFree: boolean;
  unavailableReasons: string[];
  byPhase: Map<CostPhaseName, LiveSessionUsage[]>;
}

/**
 * Reconcile active provisional live sessions against recorded `sessionUsage` rows.
 * - Excludes any live session that already has a finalized receipt (zero double-count).
 * - Excludes unmeasured active-session placeholder rows that have a live entry so they
 *   display provisional live cost instead of "missing usage".
 */
export function reconcileRunCostInputs(
  rows: readonly RunnerSessionUsage[],
  liveSessionUsage: Readonly<Record<string, LiveSessionUsage>> | undefined,
): ReconciledRunLiveCost {
  const activeLive = reconcileLiveSessionUsage(liveSessionUsage, rows);
  if (!activeLive.length) {
    return {
      receiptRows: rows,
      activeLive: [],
      liveCostUsd: null,
      liveSessionCount: 0,
      pricedLiveCount: 0,
      unpricedLiveCount: 0,
      unavailableLiveCount: 0,
      allLocalFree: false,
      unavailableReasons: [],
      byPhase: new Map(),
    };
  }

  const receiptRows = rows.filter(
    (row) =>
      isSessionReceiptFinalized(row) ||
      !activeLive.some((live) => liveSessionMatchesReceipt(live, row)),
  );
  const summary = summarizeRunLiveCost(activeLive);
  const byPhase = new Map<CostPhaseName, LiveSessionUsage[]>();
  for (const entry of activeLive) {
    const phase = liveCostPhase(entry.role);
    const list = byPhase.get(phase);
    if (list) list.push(entry);
    else byPhase.set(phase, [entry]);
  }
  const allLocalFree =
    summary.pricedLiveCount > 0 &&
    summary.pricedLiveCount === activeLive.length &&
    activeLive.every((entry) => entry.costSource === 'local-free');

  return {
    receiptRows,
    activeLive,
    liveCostUsd: summary.liveCostUsd,
    liveSessionCount: summary.liveSessionCount,
    pricedLiveCount: summary.pricedLiveCount,
    unpricedLiveCount: summary.unpricedLiveCount,
    unavailableLiveCount: summary.unavailableLiveCount,
    allLocalFree,
    unavailableReasons: summary.unavailableReasons,
    byPhase,
  };
}

export interface LiveCostHeadingView {
  subtotal: string;
  liveBadge: string | null;
  liveUnavailable: string | null;
  coverageParts: string[];
}

/** Format runner-agnostic heading, badge, and coverage text combining finalized + live spend. */
export function buildLiveCostHeading(
  finalizedSubtotal: number | null,
  live: ReconciledRunLiveCost,
  formatFinalCost: (value: number | null | undefined, reason?: string) => string,
): LiveCostHeadingView {
  const sessionLabel = `${live.liveSessionCount} live ${live.liveSessionCount === 1 ? 'session' : 'sessions'}`;
  const coverageParts: string[] = [sessionLabel];
  if (live.unpricedLiveCount > 0) coverageParts.push(`${live.unpricedLiveCount} live unpriced`);
  if (live.unavailableLiveCount > 0) {
    coverageParts.push('live cost unavailable');
  }

  if (live.liveCostUsd !== null) {
    const liveFormatted = live.allLocalFree
      ? '$0.00 local live'
      : `~${formatLiveCostUsd(live.liveCostUsd)} live`;
    if (finalizedSubtotal !== null) {
      const combined = Number((finalizedSubtotal + live.liveCostUsd).toFixed(10));
      return {
        subtotal: `Known subtotal ~${formatLiveCostUsd(combined)}`,
        liveBadge: `incl. ${liveFormatted}`,
        liveUnavailable:
          live.unavailableLiveCount > 0
            ? (live.unavailableReasons[0] ?? 'Some active sessions do not report live usage')
            : null,
        coverageParts,
      };
    }
    return {
      subtotal: liveFormatted,
      liveBadge: liveFormatted,
      liveUnavailable:
        live.unavailableLiveCount > 0
          ? (live.unavailableReasons[0] ?? 'Some active sessions do not report live usage')
          : null,
      coverageParts,
    };
  }

  if (finalizedSubtotal !== null) {
    return {
      subtotal: `Known subtotal ${formatFinalCost(finalizedSubtotal, 'unavailable')}`,
      liveBadge: null,
      liveUnavailable:
        live.unavailableLiveCount > 0
          ? (live.unavailableReasons[0] ?? 'Live cost unavailable')
          : 'Live cost unpriced',
      coverageParts,
    };
  }

  if (live.unavailableLiveCount > 0) {
    return {
      subtotal: 'Live cost unavailable',
      liveBadge: null,
      liveUnavailable:
        live.unavailableReasons[0] ?? 'Runner does not report live usage for this session',
      coverageParts,
    };
  }

  return {
    subtotal: 'Live cost unpriced',
    liveBadge: null,
    liveUnavailable:
      live.unavailableReasons[0] ?? 'Model has no reported or listed reference price',
    coverageParts,
  };
}

export interface RunCostSummaryPhase {
  phase: CostPhaseName | 'Mixed phases';
  label: string;
  detail: string | undefined;
}

export interface RunCostSummaryView {
  subtotal: string;
  coverage: string;
  estimate: string | null;
  liveBadge: string | null;
  liveUnavailable: string | null;
  isLive: boolean;
  liveCostUsd: number | null;
  totalCostUsd: number | null;
  chainTotal?: string | null;
  chainTotalCostUsd?: number | null;
  phases: RunCostSummaryPhase[];
}

export interface FinalizedCostBreakdownView {
  subtotal: number | null;
  priced: number;
  receiptCount: number;
  byPhase: Map<CostPhaseName | 'Mixed phases', { subtotal: number | null }>;
  mixedPhases: Set<CostPhaseName>;
  pricedPhases: Set<CostPhaseName>;
  unallocatedPhases: Set<CostPhaseName>;
  authoritativeUnpricedPhases: Set<CostPhaseName>;
}

const PHASE_LIST: readonly CostPhaseName[] = [
  'Implementation',
  'Review',
  'Review fix',
  'CI fix',
  'Unattributed',
];
const PHASE_ORDER: readonly (CostPhaseName | 'Mixed phases')[] = [
  'Implementation',
  'Review',
  'Review fix',
  'CI fix',
  'Mixed phases',
  'Unattributed',
];

function composeRunCostPhases(input: {
  cost: FinalizedCostBreakdownView;
  reconciled: ReconciledRunLiveCost;
  formatFinalCost: (value: number | null | undefined, reason?: string) => string;
  gapsFor: (entry: { subtotal: number | null }) => string[];
  warmReview?: { chainTotalCostUsd: number | null } | null;
}): RunCostSummaryPhase[] {
  const { cost, reconciled, formatFinalCost, gapsFor, warmReview } = input;
  if (!cost.receiptCount && reconciled.liveSessionCount === 0) return [];
  const warmChainTotalCostUsd = warmReview?.chainTotalCostUsd ?? null;
  return PHASE_ORDER.flatMap((phase) => {
    const value = cost.byPhase.get(phase);
    const phaseLive = phase === 'Mixed phases' ? undefined : reconciled.byPhase.get(phase);
    if (!value && !phaseLive?.length && (phase === 'Mixed phases' || phase === 'Unattributed')) {
      return [];
    }
    const included = phase !== 'Mixed phases' && cost.mixedPhases.has(phase);
    const liveLabel = formatPhaseLiveLabel(
      value?.subtotal ?? null,
      value ? gapsFor(value) : [],
      phaseLive,
      formatFinalCost,
    );
    const isWarmReviewValue = Boolean(warmReview && phase === 'Review' && value?.subtotal != null);
    const formattedValue = value
      ? isWarmReviewValue
        ? `+${formatFinalCost(value.subtotal)}`
        : formatFinalCost(value.subtotal, 'Cost unavailable')
      : null;
    const label =
      liveLabel ??
      (formattedValue
        ? [formattedValue, ...gapsFor(value!)].join(' · ')
        : included
          ? 'Included in mixed'
          : 'No receipt');
    const detailParts = [
      ...(phase === 'Mixed phases'
        ? [PHASE_LIST.filter((part) => cost.mixedPhases.has(part)).join(' / ')]
        : value && included
          ? ['also in mixed']
          : []),
      ...(isWarmReviewValue && warmChainTotalCostUsd != null
        ? [`chain total ${formatFinalCost(warmChainTotalCostUsd)}`]
        : []),
    ];
    return [{ phase, label, detail: detailParts.length ? detailParts.join(' · ') : undefined }];
  });
}

function formatSubtotalHeading(
  liveHeading: LiveCostHeadingView | null,
  warmReview: { chainTotalCostUsd: number | null } | null | undefined,
  subtotal: number | null,
  formatFinalCost: (value: number | null | undefined, reason?: string) => string,
): string {
  if (liveHeading) return liveHeading.subtotal;
  if (warmReview && subtotal !== null) return `Known subtotal +${formatFinalCost(subtotal)}`;
  return `Known subtotal ${formatFinalCost(subtotal, 'unavailable')}`;
}

/** Compose the combined finalized + provisional live run cost summary cleanly outside `run-cost.ts`. */
export function composeRunCostSummary(input: {
  cost: FinalizedCostBreakdownView;
  reconciled: ReconciledRunLiveCost;
  legacyEstimate?: number | null;
  estimatePhase: 'Implementation' | 'Review';
  formatFinalCost: (value: number | null | undefined, reason?: string) => string;
  gapsFor: (entry: { subtotal: number | null }) => string[];
  warmReview?: { chainTotalCostUsd: number | null } | null;
}): RunCostSummaryView | undefined {
  const { cost, reconciled, legacyEstimate, estimatePhase, formatFinalCost, gapsFor, warmReview } =
    input;
  const hasLive = reconciled.liveSessionCount > 0;
  const estimate =
    !hasLive &&
    legacyEstimate != null &&
    !cost.pricedPhases.has(estimatePhase) &&
    !cost.unallocatedPhases.has(estimatePhase) &&
    !cost.authoritativeUnpricedPhases.has(estimatePhase)
      ? `${estimatePhase === 'Review' ? 'Review' : 'Worker'} estimate ${formatFinalCost(legacyEstimate)}`
      : null;
  if (!cost.receiptCount && !estimate && !hasLive) return undefined;
  const liveHeading = hasLive
    ? buildLiveCostHeading(cost.subtotal, reconciled, formatFinalCost)
    : null;
  const finalizedCoverage = cost.receiptCount
    ? [`${cost.priced} of ${cost.receiptCount} priced`, ...gapsFor(cost)].join(' · ')
    : null;
  const coverage = liveHeading
    ? [finalizedCoverage, ...liveHeading.coverageParts].filter(Boolean).join(' · ')
    : (finalizedCoverage ?? 'No session receipts');
  const totalCostUsd =
    cost.subtotal !== null || reconciled.liveCostUsd !== null
      ? Number(((cost.subtotal ?? 0) + (reconciled.liveCostUsd ?? 0)).toFixed(10))
      : null;
  const warmChainTotalCostUsd = warmReview?.chainTotalCostUsd ?? null;
  const chainTotal =
    warmChainTotalCostUsd != null ? `Chain total ${formatFinalCost(warmChainTotalCostUsd)}` : null;
  return {
    subtotal: formatSubtotalHeading(liveHeading, warmReview, cost.subtotal, formatFinalCost),
    coverage,
    estimate,
    liveBadge: liveHeading?.liveBadge ?? null,
    liveUnavailable: liveHeading?.liveUnavailable ?? null,
    isLive: hasLive,
    liveCostUsd: reconciled.liveCostUsd,
    totalCostUsd,
    ...(chainTotal ? { chainTotal, chainTotalCostUsd: warmChainTotalCostUsd } : {}),
    phases: composeRunCostPhases({ cost, reconciled, formatFinalCost, gapsFor, warmReview }),
  };
}

/** Format one phase's combined finalized + live label without any per-runner branches. */
export function formatPhaseLiveLabel(
  finalizedSubtotal: number | null,
  finalizedGaps: string[],
  phaseLive: readonly LiveSessionUsage[] | undefined,
  formatFinalCost: (value: number | null | undefined, reason?: string) => string,
): string | null {
  if (!phaseLive?.length) return null;
  const summary = summarizeRunLiveCost(phaseLive);
  const allLocal =
    summary.pricedLiveCount > 0 &&
    summary.pricedLiveCount === phaseLive.length &&
    phaseLive.every((entry) => entry.costSource === 'local-free');

  if (summary.liveCostUsd !== null) {
    const liveText = allLocal
      ? '$0.00 local live'
      : `~${formatLiveCostUsd(summary.liveCostUsd)} live`;
    if (finalizedSubtotal !== null) {
      const combined = Number((finalizedSubtotal + summary.liveCostUsd).toFixed(10));
      return [`~${formatLiveCostUsd(combined)} (incl. ${liveText})`, ...finalizedGaps].join(' · ');
    }
    return [liveText, ...finalizedGaps].join(' · ');
  }

  const liveNote =
    summary.unavailableLiveCount > 0 ? 'Live cost unavailable' : 'Live cost unpriced';
  if (finalizedSubtotal !== null) {
    return [formatFinalCost(finalizedSubtotal), liveNote, ...finalizedGaps].join(' · ');
  }
  return [liveNote, ...finalizedGaps].join(' · ');
}
