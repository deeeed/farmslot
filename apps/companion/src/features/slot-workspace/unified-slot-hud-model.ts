import {
  extractRunArtifactManifest,
  isBlockedAtOpenHumanGate,
  isTerminalRunStatus,
  liveGateParkView,
  type NativeSessionInfo,
  type RecipeRunArtifactGroup,
  type Run,
  type RunDecision,
  type RunListRow,
  type SlotStatus,
  type TaskProgressStructured,
  type TaskProgressSummary,
} from '@farmslot/protocol';
import {
  humanGateBlockingReason,
  nativeWorkerBinding,
  nativeWorkerTargetLive,
  nativeWorkerTargets,
  type NativeWorkerViewTarget,
  runCostSummaryForRun,
} from '@farmslot/review-dispatch';
import { colors } from '@farmslot/theme';

import {
  type ArtifactManifestEntry,
  artifactsForRecipeRun,
  DECISION_EVIDENCE_RECIPE_RUN_PARAM,
  groupVisualArtifactPairs,
} from '../../lib/artifact-url';
import { presentDecision } from '../../lib/decision-presentation';
import { runWorkspacePathnameForStatus } from '../../lib/legacy-run-route';
import { buildCompanionNativeRunProgress } from '../../lib/native-run-progress';
import { companionRunStatusColor, companionRunStatusLabel } from '../../lib/run-status-display';
import { isCopilotNativeSession, isLiveNativeSession } from '../../lib/sessions-screen';
import {
  selectPrimaryWorkspaceDecision,
  workspaceDecisionKind,
} from '../../lib/workspace-decisions';

export type SlotConversationMode = 'native' | 'terminal';
export type SlotConversationModePreference = 'auto' | SlotConversationMode;
export type SlotWorkspaceViewMode = 'timeline' | 'native' | 'terminal';
export type SlotWorkspaceViewModePreference = 'auto' | SlotWorkspaceViewMode;

export type SlotInspectorTab =
  | 'evidence'
  | 'gate'
  | 'diff'
  | 'files'
  | 'timeline'
  | 'slot-controls';

export type UnifiedSlotStatusKind = 'active' | 'loading' | 'idle' | 'historical' | 'unavailable';

export interface UnifiedSlotNativeTarget {
  sessionId: string;
  executionNodeId: string;
  runId?: string;
  contextId?: string;
  leaseId?: string;
  generation?: string;
  label?: string;
  readOnly: boolean;
  source: 'run-context' | 'slot-context' | 'standalone-session';
}

export interface UnifiedSlotBlockedAlert {
  tone: 'warn' | 'fail';
  reason: string;
  decisionId: string | null;
  decisionKind: string | null;
  actionLabel: 'Resolve →' | 'Review →' | 'Inspect →';
}

export interface UnifiedSlotStepProgress {
  completed: number;
  total: number;
  label: string;
}

export interface UnifiedSlotHudModel {
  mode: 'idle' | 'active';
  statusKind: UnifiedSlotStatusKind;
  pinnedHistoricalRun: boolean;
  canStartRun: boolean;
  slotId: string;
  branch: string | null;
  runId: string | null;
  runTitle: string | null;
  phaseLabel: string;
  phaseToneColor: string;
  stepProgress: UnifiedSlotStepProgress | null;
  checklistLabel: string | null;
  formattedSpend: string | null;
  blockedAlert: UnifiedSlotBlockedAlert | null;
  evidenceCount: number;
  visualPairCount: number;
  hasEvidence: boolean;
  availableModes: {
    native: boolean;
    terminal: boolean;
  };
  defaultConversationMode: SlotConversationMode;
  defaultViewMode: SlotWorkspaceViewMode;
  nativeTarget: UnifiedSlotNativeTarget | null;
  availableSheetTabs: SlotInspectorTab[];
  defaultSheetTab: SlotInspectorTab;
}

export interface BuildUnifiedSlotHudInput {
  slotId: string;
  slot?: SlotStatus | null;
  run?: Run | null;
  boundRunId?: string | null;
  requestedRunId?: string | null;
  runLoading?: boolean;
  recipeRuns?: readonly RecipeRunArtifactGroup[];
  selectedRecipeRunId?: string | null;
  activeTaskProgress?: TaskProgressStructured | TaskProgressSummary | null;
  standaloneSessions?: readonly NativeSessionInfo[];
  copilotNativeSession?: { sessionId: string; executionNodeId?: string } | null;
}

export type RunCardDestinationHref =
  | {
      pathname: '/workspace/slot/[slotId]/slot';
      params: { slotId: string; runId: string; recipeRun: string };
    }
  | {
      pathname: ReturnType<typeof runWorkspacePathnameForStatus>;
      params: { runId: string; recipeRun: string };
    };

const DOLLAR_AMOUNT_RE = /\$([0-9]+(?:\.[0-9]+)?)/;

function normalizePathForMatch(value: string | null | undefined): string {
  const trimmed = value?.trim() ?? '';
  if (!trimmed) return '';
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed;
}

function formatCompactUsd(amount: number, approximate = false): string {
  const prefix = approximate ? '~$' : '$';
  if (!Number.isFinite(amount) || amount < 0) return `${prefix}0.00`;
  if (amount === 0) return `${prefix}0.00`;
  if (amount < 0.01) return `${prefix}${amount.toFixed(4)}`;
  return `${prefix}${amount.toFixed(2)}`;
}

/**
 * Derive compact formatted spend (e.g. `$0.42` or `~$0.42`) strictly from recorded
 * run cost/usage receipts via `@farmslot/review-dispatch`. Returns `null` when no
 * priced cost is recorded — never fabricates a number.
 */
export function formatRecordedRunSpend(run: Run | null | undefined): string | null {
  if (!run) return null;
  const summary = runCostSummaryForRun(run);
  if (!summary) return null;

  const subtotalMatch = DOLLAR_AMOUNT_RE.exec(summary.subtotal);
  if (subtotalMatch) {
    const parsed = Number(subtotalMatch[1]);
    if (Number.isFinite(parsed)) {
      return formatCompactUsd(parsed, false);
    }
  }

  if (summary.estimate) {
    const estimateMatch = DOLLAR_AMOUNT_RE.exec(summary.estimate);
    if (estimateMatch) {
      const parsed = Number(estimateMatch[1]);
      if (Number.isFinite(parsed)) {
        return formatCompactUsd(parsed, true);
      }
    }
  }

  return null;
}

function selectPreferredNativeWorkerTarget(
  run: Run,
  allowArchived = false,
): NativeWorkerViewTarget | null {
  const contexts = run.agentContexts ?? [];
  const targets = nativeWorkerTargets(contexts);
  if (targets.length === 0) return null;

  const roleByContextId = new Map(contexts.map((context) => [context.id, context.role] as const));
  const liveTargets = targets.filter(nativeWorkerTargetLive);
  if (liveTargets.length > 0) {
    return (
      liveTargets.find((target) => roleByContextId.get(target.contextId) === 'primary') ??
      liveTargets[0] ??
      null
    );
  }

  // Keep the most recent context target readable for native-transport, active, or pinned historical runs.
  if (allowArchived || run.transport === 'native' || !isTerminalRunStatus(run.status)) {
    return (
      targets.find((target) => roleByContextId.get(target.contextId) === 'primary') ??
      targets[0] ??
      null
    );
  }

  return null;
}

function resolveSlotContextNativeTarget(
  slot: SlotStatus | null | undefined,
): UnifiedSlotNativeTarget | null {
  const contexts = slot?.agentContexts ?? [];
  if (contexts.length === 0) return null;
  const candidates = contexts.flatMap((context) => {
    const resolved = nativeWorkerBinding(contexts, context);
    return resolved ? [{ context, ...resolved }] : [];
  });
  if (candidates.length === 0) return null;
  const preferred =
    candidates.find((item) => !item.readOnly && item.context.role === 'primary') ??
    candidates.find((item) => !item.readOnly) ??
    candidates[0];
  if (!preferred) return null;
  return {
    sessionId: preferred.binding.sessionId,
    executionNodeId: preferred.binding.executionNodeId,
    runId: preferred.context.runId ?? undefined,
    contextId: preferred.context.id,
    leaseId: preferred.binding.leaseId,
    generation: preferred.binding.generation ?? '',
    label: preferred.context.label,
    readOnly: preferred.readOnly,
    source: 'slot-context',
  };
}

/**
 * Returns true when the slot or run already carries a direct native worker binding
 * so the controller can skip standalone `native.session.list` discovery.
 */
export function hasDirectWorkerNativeTarget({
  slot,
  run,
  isActiveRun,
}: {
  slot?: SlotStatus | null;
  run?: Run | null;
  isActiveRun: boolean;
}): boolean {
  if (!isActiveRun) return false;
  if (run && selectPreferredNativeWorkerTarget(run)) return true;
  return Boolean(resolveSlotContextNativeTarget(slot));
}

export function resolveSlotExecutionNodeId(
  slot: Pick<SlotStatus, 'machine' | 'health'> | null | undefined,
): string | null {
  if (!slot) return null;
  if (slot.health?.ssh === 'LOCAL') return 'local';
  return slot.machine?.trim() || null;
}

function sessionMatchesSlotHost(
  session: Pick<NativeSessionInfo, 'executionNodeId'>,
  slot: Pick<SlotStatus, 'machine' | 'health'>,
): boolean {
  if (session.executionNodeId === slot.machine) return true;
  if (session.executionNodeId === 'local' && slot.health?.ssh === 'LOCAL') return true;
  return false;
}

/**
 * Resolve the primary native conversation bound to a slot/run:
 * 1. Active run's native worker session (preferring live primary context), or a terminal
 *    pinned historical run's read-only archived conversation. Never bind a still-live run
 *    that moved to another slot on a historical link.
 * 2. Lightweight slot `agentContexts` native session summary (before `run.get` lands).
 * 3. Live standalone native session whose cwd + host match the slot checkout (live slots only).
 */
export function resolveSlotNativeTarget({
  slot,
  run,
  isActiveRun,
  pinnedHistoricalRun = false,
  standaloneSessions,
  copilotNativeSession,
}: {
  slot?: SlotStatus | null;
  run?: Run | null;
  isActiveRun: boolean;
  pinnedHistoricalRun?: boolean;
  standaloneSessions?: readonly NativeSessionInfo[];
  copilotNativeSession?: { sessionId: string; executionNodeId?: string } | null;
}): UnifiedSlotNativeTarget | null {
  if (run && (isActiveRun || (pinnedHistoricalRun && isTerminalRunStatus(run.status)))) {
    const workerTarget = selectPreferredNativeWorkerTarget(run, pinnedHistoricalRun);
    if (workerTarget) {
      return {
        sessionId: workerTarget.binding.sessionId,
        executionNodeId: workerTarget.binding.executionNodeId,
        runId: run.id,
        contextId: workerTarget.contextId,
        leaseId: workerTarget.binding.leaseId,
        generation: workerTarget.binding.generation ?? '',
        label: workerTarget.label,
        readOnly: pinnedHistoricalRun || workerTarget.readOnly || isTerminalRunStatus(run.status),
        source: 'run-context',
      };
    }
  }

  // A pinned historical run must never fall back to a live slot or standalone session.
  if (pinnedHistoricalRun) return null;

  if (isActiveRun) {
    const slotContextTarget = resolveSlotContextNativeTarget(slot);
    if (slotContextTarget) return slotContextTarget;
  }

  if (slot && standaloneSessions && standaloneSessions.length > 0) {
    const slotRepo = normalizePathForMatch(slot.repo);
    if (slotRepo) {
      const copilotRef = copilotNativeSession ? { nativeSession: copilotNativeSession } : null;
      const matched = standaloneSessions
        .slice()
        .reverse()
        .find((session) => {
          if (session.workerManaged) return false;
          if (!isLiveNativeSession(session)) return false;
          if (isCopilotNativeSession(session, copilotRef)) return false;
          if (!sessionMatchesSlotHost(session, slot)) return false;
          return normalizePathForMatch(session.cwd) === slotRepo;
        });
      if (matched) {
        return {
          sessionId: matched.id,
          executionNodeId: matched.executionNodeId,
          label: `${matched.runner} · ${matched.observedModel ?? matched.model ?? 'Default'}`,
          readOnly: false,
          source: 'standalone-session',
        };
      }
    }
  }

  return null;
}

function selectPendingDecision(run: Run): RunDecision | null {
  const primary = selectPrimaryWorkspaceDecision(run);
  if (primary && !primary.resolvedAt) return primary;
  const unresolved = (run.decisions ?? []).find((decision) => !decision.resolvedAt);
  return unresolved ?? null;
}

function firstNonEmptyLine(text: string | null | undefined): string {
  if (!text) return '';
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return '';
}

/**
 * Derive the high-contrast single-row Blocked / Needs Decision alert banner shown
 * directly under the Run HUD ONLY when a run is blocked or awaiting human action.
 */
export function deriveSlotBlockedAlert(
  run: Run | null | undefined,
): UnifiedSlotBlockedAlert | null {
  if (!run) return null;
  const pendingDecision = selectPendingDecision(run);
  const openHumanGate = isBlockedAtOpenHumanGate(run);
  const blockedStatus =
    run.status === 'blocked' ||
    run.status === 'human-gating' ||
    run.status === 'needs-decision' ||
    run.status === 'review-failed' ||
    Boolean(run.waitingForOperator);

  if (!pendingDecision && !openHumanGate && !blockedStatus) {
    return null;
  }

  const decisionKind = pendingDecision ? workspaceDecisionKind(pendingDecision) : null;
  const presentation = pendingDecision
    ? presentDecision({
        ...pendingDecision,
        slotId: run.slotId ?? null,
        context: pendingDecision.context ?? {},
      })
    : null;
  const gateReason = humanGateBlockingReason(run);

  const reason =
    firstNonEmptyLine(gateReason) ||
    firstNonEmptyLine(pendingDecision?.title) ||
    firstNonEmptyLine(presentation?.summary) ||
    firstNonEmptyLine(pendingDecision?.description) ||
    firstNonEmptyLine(run.error) ||
    (run.status === 'human-gating'
      ? 'Awaiting human review gate'
      : run.status === 'needs-decision'
        ? 'Needs human decision'
        : run.status === 'review-failed'
          ? 'Review check failed'
          : 'Run blocked — needs attention');

  const isReviewKind =
    decisionKind === 'review' ||
    decisionKind === 'ready' ||
    decisionKind === 'no-change' ||
    run.status === 'human-gating';

  const actionLabel: UnifiedSlotBlockedAlert['actionLabel'] = isReviewKind
    ? 'Review →'
    : pendingDecision || run.status === 'needs-decision'
      ? 'Resolve →'
      : 'Inspect →';

  const tone: UnifiedSlotBlockedAlert['tone'] =
    run.status === 'failed' || run.status === 'review-failed' ? 'fail' : 'warn';

  return {
    tone,
    reason,
    decisionId: pendingDecision?.id ?? null,
    decisionKind,
    actionLabel,
  };
}

function deriveStepProgress(
  run: Run | null | undefined,
  activeTaskProgress: TaskProgressStructured | TaskProgressSummary | null | undefined,
): UnifiedSlotStepProgress | null {
  const steps = run?.steps ?? [];
  if (steps.length > 0) {
    const completed = steps.filter(
      (step) => step.status === 'done' || step.status === 'skipped',
    ).length;
    return {
      completed,
      total: steps.length,
      label: `${completed}/${steps.length}`,
    };
  }
  if (activeTaskProgress && activeTaskProgress.totalSteps > 0) {
    const completed = activeTaskProgress.completedSteps;
    const total = activeTaskProgress.totalSteps;
    return {
      completed,
      total,
      label: `${completed}/${total}`,
    };
  }
  return null;
}

/**
 * Merge artifacts while respecting explicit evidence scope:
 * - When `preferDecisionEvidence` is true (e.g. `recipeRun=decision-evidence`), run-manifest
 *   decision evidence takes precedence on duplicate paths.
 * - Otherwise, the selected (or promoted) recipe attempt's artifacts take precedence so
 *   duplicate paths preserve that attempt's `recipeRunId`, `bundleDigest`, and `sha256`.
 */
export function mergeSlotInspectorArtifacts(
  run: Run | null | undefined,
  recipeRuns: readonly RecipeRunArtifactGroup[],
  selectedRecipeRunId?: string | null,
  options?: { preferDecisionEvidence?: boolean },
): ArtifactManifestEntry[] {
  const seenPaths = new Set<string>();
  const merged: ArtifactManifestEntry[] = [];
  const preferDecisionEvidence = Boolean(options?.preferDecisionEvidence);

  const pushUnique = (entries: readonly ArtifactManifestEntry[]) => {
    for (const artifact of entries) {
      if (seenPaths.has(artifact.path)) continue;
      seenPaths.add(artifact.path);
      merged.push(artifact);
    }
  };

  const selectedGroup = preferDecisionEvidence
    ? undefined
    : selectedRecipeRunId
      ? recipeRuns.find((group) => group.id === selectedRecipeRunId)
      : (recipeRuns.find((group) => group.promoted) ?? recipeRuns[0]);

  if (preferDecisionEvidence) {
    if (run) pushUnique(extractRunArtifactManifest(run));
    return merged;
  }

  if (selectedGroup) {
    pushUnique(artifactsForRecipeRun(selectedGroup));
  }
  if (run) {
    pushUnique(extractRunArtifactManifest(run));
  }

  return merged;
}

function countUniqueEvidence(
  run: Run | null | undefined,
  recipeRuns: readonly RecipeRunArtifactGroup[],
  selectedRecipeRunId?: string | null,
): { evidenceCount: number; visualPairCount: number } {
  const combined = mergeSlotInspectorArtifacts(run, recipeRuns, selectedRecipeRunId);
  const seenPaths = new Set(combined.map((entry) => entry.path));
  for (const group of recipeRuns) {
    for (const artifact of artifactsForRecipeRun(group)) {
      if (seenPaths.has(artifact.path)) continue;
      seenPaths.add(artifact.path);
      combined.push(artifact);
    }
  }
  const pairs = groupVisualArtifactPairs(combined, (artifact) => artifact.path).pairs;
  return {
    evidenceCount: combined.length,
    visualPairCount: pairs.length,
  };
}

function deriveIdleSlotStatus(
  slot: SlotStatus | null | undefined,
  boundRunId: string | null | undefined,
  runLoading: boolean,
): {
  statusKind: UnifiedSlotStatusKind;
  phaseLabel: string;
  phaseToneColor: string;
  canStartRun: boolean;
} {
  if (runLoading || boundRunId || slot?.lifecycle === 'busy' || slot?.lifecycle === 'held') {
    return {
      statusKind: 'loading',
      phaseLabel: slot?.taskPhase?.trim() || 'Loading run…',
      phaseToneColor: colors.accent,
      canStartRun: false,
    };
  }
  if (slot?.lifecycle === 'manual') {
    return {
      statusKind: 'unavailable',
      phaseLabel: 'Manual',
      phaseToneColor: colors.statusWarn,
      canStartRun: false,
    };
  }
  if (slot?.lifecycle === 'disabled' || (slot && !slot.enabled)) {
    return {
      statusKind: 'unavailable',
      phaseLabel: 'Disabled',
      phaseToneColor: colors.textMuted,
      canStartRun: false,
    };
  }
  if (slot && !slot.dispatchable) {
    return {
      statusKind: 'unavailable',
      phaseLabel: 'Blocked',
      phaseToneColor: colors.statusWarn,
      canStartRun: false,
    };
  }
  return {
    statusKind: 'idle',
    phaseLabel: 'Idle',
    phaseToneColor: colors.textMuted,
    canStartRun: Boolean(slot && slot.enabled && slot.dispatchable && slot.lifecycle === 'ready'),
  };
}

/**
 * Pure view model for the Unified Slot-Centric, Conversation-First View.
 */
export function buildUnifiedSlotHudModel(input: BuildUnifiedSlotHudInput): UnifiedSlotHudModel {
  const {
    slotId,
    slot = null,
    run = null,
    boundRunId = slot?.currentRunId ?? null,
    requestedRunId = null,
    runLoading = false,
    recipeRuns = [],
    selectedRecipeRunId = null,
    activeTaskProgress = null,
    standaloneSessions,
    copilotNativeSession,
  } = input;

  const normalizedRequestedRunId = requestedRunId?.trim() || null;
  const normalizedBoundRunId = boundRunId?.trim() || null;

  // An explicit route `runId` that does not match the slot's current live bound run
  // (or points to a terminal run while the slot has no bound run) is a pinned historical view.
  const pinnedHistoricalRun = Boolean(
    normalizedRequestedRunId &&
    (normalizedBoundRunId
      ? normalizedRequestedRunId !== normalizedBoundRunId
      : !run || isTerminalRunStatus(run.status)),
  );

  const isActiveRun = Boolean(
    !pinnedHistoricalRun &&
    run &&
    ((normalizedBoundRunId && run.id === normalizedBoundRunId) ||
      (!isTerminalRunStatus(run.status) && liveGateParkView(run)?.slotState !== 'freed')),
  );

  const mode: UnifiedSlotHudModel['mode'] = isActiveRun ? 'active' : 'idle';
  const branch = slot?.branch?.trim() || run?.branch?.trim() || null;

  const nativeTarget = resolveSlotNativeTarget({
    slot,
    run,
    isActiveRun,
    pinnedHistoricalRun,
    standaloneSessions,
    copilotNativeSession,
  });

  // Never offer a live slot terminal for a pinned historical run — doing so would attach
  // to a successor run on the same slot and violate view identity.
  const hasTerminal =
    !pinnedHistoricalRun &&
    Boolean(slotId.trim() || (run?.reviewWorkspace && !run.reviewWorkspace.cleanedAt));
  const availableModes = {
    native: Boolean(nativeTarget),
    terminal: hasTerminal,
  };

  // Prefer native chat whenever a bound or live native session exists on the slot/run.
  const defaultConversationMode: SlotConversationMode = availableModes.native
    ? 'native'
    : 'terminal';

  const { evidenceCount, visualPairCount } = countUniqueEvidence(
    run,
    recipeRuns,
    selectedRecipeRunId,
  );
  const hasEvidence = evidenceCount > 0;

  if (pinnedHistoricalRun) {
    const historicalRun = run;
    const availableSheetTabs: SlotInspectorTab[] = [
      ...(historicalRun ? (['evidence'] as SlotInspectorTab[]) : []),
      ...(historicalRun && (historicalRun.decisions?.length ?? 0) > 0
        ? (['gate'] as SlotInspectorTab[])
        : []),
      'diff',
      ...(historicalRun ? (['files', 'timeline'] as SlotInspectorTab[]) : []),
      'slot-controls',
    ];
    return {
      mode: 'idle',
      statusKind: 'historical',
      pinnedHistoricalRun: true,
      canStartRun: false,
      slotId,
      branch: historicalRun?.branch?.trim() || branch,
      runId: historicalRun?.id ?? normalizedRequestedRunId,
      runTitle:
        historicalRun?.ticketOrPr?.trim() ||
        historicalRun?.summary?.trim() ||
        historicalRun?.id ||
        normalizedRequestedRunId,
      phaseLabel: historicalRun
        ? `Historical · ${companionRunStatusLabel(historicalRun)}`
        : 'Historical run',
      phaseToneColor: historicalRun ? companionRunStatusColor(historicalRun) : colors.textMuted,
      stepProgress: deriveStepProgress(historicalRun, activeTaskProgress),
      checklistLabel: null,
      formattedSpend: formatRecordedRunSpend(historicalRun),
      blockedAlert: null,
      evidenceCount,
      visualPairCount,
      hasEvidence,
      availableModes,
      defaultConversationMode,
      defaultViewMode: defaultConversationMode,
      nativeTarget,
      availableSheetTabs,
      defaultSheetTab: hasEvidence ? 'evidence' : historicalRun ? 'timeline' : 'slot-controls',
    };
  }

  if (mode === 'idle') {
    const idleStatus = deriveIdleSlotStatus(slot, normalizedBoundRunId, runLoading);
    const availableSheetTabs: SlotInspectorTab[] = [
      ...(run ? (['evidence'] as SlotInspectorTab[]) : []),
      'diff',
      ...(run ? (['files', 'timeline'] as SlotInspectorTab[]) : []),
      'slot-controls',
    ];
    return {
      mode: 'idle',
      statusKind: idleStatus.statusKind,
      pinnedHistoricalRun: false,
      canStartRun: idleStatus.canStartRun,
      slotId,
      branch,
      runId: run?.id ?? null,
      runTitle: null,
      phaseLabel: idleStatus.phaseLabel,
      phaseToneColor: idleStatus.phaseToneColor,
      stepProgress: null,
      checklistLabel: null,
      formattedSpend: null,
      blockedAlert: null,
      evidenceCount,
      visualPairCount,
      hasEvidence,
      availableModes,
      defaultConversationMode,
      defaultViewMode: defaultConversationMode,
      nativeTarget,
      availableSheetTabs,
      defaultSheetTab: 'slot-controls',
    };
  }

  const activeRun = run!;
  const progressView = buildCompanionNativeRunProgress(activeRun, activeTaskProgress);
  const blockedAlert = deriveSlotBlockedAlert(activeRun);
  const phaseLabel = companionRunStatusLabel(activeRun);
  const phaseToneColor = companionRunStatusColor(activeRun);
  const stepProgress = deriveStepProgress(activeRun, activeTaskProgress);
  const formattedSpend = formatRecordedRunSpend(activeRun);
  const hasAnyDecision = (activeRun.decisions?.length ?? 0) > 0 || Boolean(blockedAlert);

  const availableSheetTabs: SlotInspectorTab[] = [
    'evidence',
    ...(hasAnyDecision ? (['gate'] as SlotInspectorTab[]) : []),
    'diff',
    'files',
    'timeline',
    'slot-controls',
  ];

  const defaultSheetTab: SlotInspectorTab = blockedAlert
    ? 'gate'
    : hasEvidence
      ? 'evidence'
      : 'timeline';

  return {
    mode: 'active',
    statusKind: 'active',
    pinnedHistoricalRun: false,
    canStartRun: false,
    slotId,
    branch,
    runId: activeRun.id,
    runTitle: activeRun.ticketOrPr?.trim() || activeRun.summary?.trim() || activeRun.id,
    phaseLabel,
    phaseToneColor,
    stepProgress,
    checklistLabel: progressView?.checklistLabel ?? null,
    formattedSpend,
    blockedAlert,
    evidenceCount,
    visualPairCount,
    hasEvidence,
    availableModes,
    defaultConversationMode,
    defaultViewMode: 'timeline',
    nativeTarget,
    availableSheetTabs,
    defaultSheetTab,
  };
}

/**
 * Resolve the active conversation mode honoring user toggle only when that mode is available.
 */
export function resolveSlotConversationMode(
  model: Pick<UnifiedSlotHudModel, 'availableModes' | 'defaultConversationMode'>,
  override: SlotConversationModePreference | null | undefined,
): SlotConversationMode {
  if (override === 'native' && model.availableModes.native) return 'native';
  if (override === 'terminal' && model.availableModes.terminal) return 'terminal';
  return model.defaultConversationMode;
}

/**
 * Normalize an optional route `mode` query param (`timeline`, `chat`, `native`, `terminal`).
 */
export function parseSlotWorkspaceModeParam(
  raw: string | string[] | null | undefined,
): SlotWorkspaceViewMode | null {
  const first = Array.isArray(raw) ? raw[0] : raw;
  const normalized = first?.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === 'timeline') return 'timeline';
  if (normalized === 'chat' || normalized === 'native') return 'native';
  if (normalized === 'terminal') return 'terminal';
  return null;
}

/**
 * List the available view modes in header display order: Timeline | Chat | Terminal.
 */
export function availableSlotWorkspaceViewModes(
  model: Pick<UnifiedSlotHudModel, 'mode' | 'availableModes'>,
): SlotWorkspaceViewMode[] {
  const modes: SlotWorkspaceViewMode[] = [];
  if (model.mode === 'active') modes.push('timeline');
  if (model.availableModes.native) modes.push('native');
  if (model.availableModes.terminal) modes.push('terminal');
  return modes;
}

function isViewModeAvailable(
  model: Pick<UnifiedSlotHudModel, 'mode' | 'availableModes'>,
  candidate: SlotWorkspaceViewMode,
): boolean {
  if (candidate === 'timeline') return model.mode === 'active';
  if (candidate === 'native') return model.availableModes.native;
  return model.availableModes.terminal;
}

/**
 * Resolve the active 3-way SlotWorkspace view mode (`timeline` | `native` | `terminal`):
 * 1. Explicit user tap preference (`preference` !== `'auto'`) when available.
 * 2. Explicit route `mode` query param (`?mode=chat`, `?mode=native`, `?mode=terminal`, `?mode=timeline`) when available.
 * 3. Default: `'timeline'` for active runs; `'native'` (if available) else `'terminal'` for idle slots.
 */
export function resolveSlotWorkspaceViewMode(
  model: Pick<UnifiedSlotHudModel, 'mode' | 'availableModes' | 'defaultViewMode'>,
  options?: {
    routeMode?: string | string[] | null;
    preference?: SlotWorkspaceViewModePreference | null;
  },
): SlotWorkspaceViewMode {
  const preference = options?.preference;
  if (preference && preference !== 'auto' && isViewModeAvailable(model, preference)) {
    return preference;
  }

  const parsedRouteMode = parseSlotWorkspaceModeParam(options?.routeMode);
  if (parsedRouteMode && isViewModeAvailable(model, parsedRouteMode)) {
    return parsedRouteMode;
  }

  return model.defaultViewMode;
}

/**
 * Resolve where tapping a run card in Runs / Review lists should navigate:
 * - Slot-bound active/non-terminal runs (whose slot has not been freed via park) open the
 *   Unified Slot View seamlessly.
 * - Completed/terminal runs and detached runs without a slot open `/workspace/run/[runId]/*`.
 */
export function resolveRunCardHref(
  run: Pick<RunListRow, 'id' | 'slotId' | 'status'> & Partial<Pick<Run, 'park'>>,
): RunCardDestinationHref {
  const slotId = run.slotId?.trim();
  const slotFreedByPark = liveGateParkView(run)?.slotState === 'freed';
  if (slotId && !isTerminalRunStatus(run.status) && !slotFreedByPark) {
    return {
      pathname: '/workspace/slot/[slotId]/slot',
      params: {
        slotId,
        runId: run.id,
        recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
      },
    };
  }
  return {
    pathname: runWorkspacePathnameForStatus(run.status),
    params: {
      runId: run.id,
      recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
    },
  };
}
