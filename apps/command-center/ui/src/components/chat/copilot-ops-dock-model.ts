import {
  type DecisionAction,
  type DecisionListResult,
  type FleetStatusResult,
  isActiveListRun,
  Methods,
  type PendingDecision,
  type RunListResult,
  type RunListRow,
  type RunStatus,
  type RunStep,
} from '@farmslot/protocol';
import {
  type ResourceQuery,
  resourceQuery,
  type ResourceQueryStatus,
} from '@farmslot/protocol/client-cache';
import { evidenceOnlyDecisionIds, isResultDecision } from '@farmslot/review-dispatch';

export const MAX_COPILOT_OPS_DOCK_RUNS = 5;

const SAFE_QUICK_ACTION_IDS = new Set(['approve', 'reject', 'continue', 'retry']);

const COMPLEX_DECISION_TYPES = new Set([
  'engine_result_decision',
  'improvement',
  'retrospective',
  'engine_learnings_draft',
]);

const COMPLEX_PAYLOAD_KINDS = new Set([
  'result-decision',
  'review',
  'ready',
  'retrospective',
  'improvement',
  'learnings-draft',
  'roadmap-promotion',
]);

const ATTENTION_RUN_STATUS_RANK: Partial<Record<RunStatus, number>> = {
  'needs-decision': 0,
  'human-gating': 1,
  blocked: 2,
  'review-failed': 3,
  failed: 4,
};

export interface CopilotOpsDockFilters {
  projects: readonly string[];
  machines: readonly string[];
}

export interface CopilotOpsDockQuickAction {
  id: string;
  label: string;
  style: DecisionAction['style'];
  description?: string;
}

export interface CopilotOpsDockDecisionItem {
  id: string;
  runId?: string;
  type: string;
  typeLabel: string;
  title: string;
  ticketOrPr?: string;
  slotId: string | null;
  createdAt: string;
  quickActions: CopilotOpsDockQuickAction[];
  inspectHref: string;
  askPrompt: string;
}

export interface CopilotOpsDockRunItem {
  id: string;
  shortId: string;
  project: string;
  ticketOrPr: string;
  status: RunStatus;
  needsAttention: boolean;
  slotId: string | null;
  activeStep?: string;
  runHref: string;
  askPrompt: string;
}

export type CopilotOpsDockReadState = 'ready' | 'loading' | 'error';

export interface CopilotOpsDockState {
  pendingDecisions: CopilotOpsDockDecisionItem[];
  activeRuns: CopilotOpsDockRunItem[];
  totalActiveRuns: number;
  overflowRunCount: number;
  filteredOutDecisionCount: number;
  filteredOutRunCount: number;
  readState: CopilotOpsDockReadState;
  hasAttention: boolean;
  isEmpty: boolean;
  summaryLabel: string;
  decisionPillLabel: string;
  runPillLabel: string;
}

export type CopilotOpsDecisionInput = PendingDecision & { resolvedAt?: string };

export interface CopilotOpsDockInput {
  runs: readonly RunListRow[];
  decisions: readonly CopilotOpsDecisionInput[];
  workspaceAccess: 'farm' | 'native' | 'none';
  runsStatus?: ResourceQueryStatus;
  runsHasData?: boolean;
  runsError?: boolean;
  decisionsStatus?: ResourceQueryStatus;
  decisionsHasData?: boolean;
  decisionsError?: boolean;
  filters?: CopilotOpsDockFilters;
  slotProjectMap?: ReadonlyMap<string, string>;
}

/** Shared cached query for active runs; matches state.ts cache identity with zero duplicate reads. */
export function copilotOpsRunsQuery(enabled: boolean): ResourceQuery<RunListResult> | undefined {
  return enabled ? resourceQuery<RunListResult>(Methods.RUN_LIST, { active: true }) : undefined;
}

/** Shared cached query for pending decisions; matches state.ts cache identity and 30s pacing. */
export function copilotOpsDecisionsQuery(
  enabled: boolean,
): ResourceQuery<DecisionListResult> | undefined {
  if (!enabled) return undefined;
  return {
    ...resourceQuery<DecisionListResult>(Methods.DECISION_LIST),
    rereadIntervalMs: { decisions: 30_000 },
  };
}

/** Shared cached query for fleet slot-to-project mapping; matches state.ts cache identity. */
export function copilotOpsFleetQuery(
  enabled: boolean,
): ResourceQuery<FleetStatusResult> | undefined {
  return enabled ? resourceQuery<FleetStatusResult>(Methods.FLEET_STATUS) : undefined;
}

function slotMachine(slotId: string): string {
  return slotId.split('-')[0] ?? '';
}

function humanizeTypeSuffix(value: string): string {
  return value
    .split('_')
    .filter(Boolean)
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join(' ');
}

export function copilotOpsDecisionTypeLabel(type: string): string {
  switch (type) {
    case 'collision_check':
      return 'Collision check';
    case 'plan_confirmation':
      return 'Plan confirmation';
    case 'retrospective':
      return 'Retrospective';
    case 'review_posting':
      return 'Review posting';
    case 'blocked_alert':
      return 'Blocked alert';
    case 'review_comments':
      return 'Review comments';
    case 'ci_ci_timeout':
      return 'CI timeout';
    case 'ci_ci_failed':
      return 'CI failed';
    case 'ci_merge_conflict':
      return 'Merge conflict';
    case 'ci_review_comments':
      return 'Review comments';
    case 'ci_review_comments_early':
      return 'Early review comments';
    case 'improvement':
      return 'Improvement';
    case 'recipe_strategy':
      return 'Recipe strategy';
    default:
      if (type.startsWith('engine_'))
        return `Engine ${humanizeTypeSuffix(type.slice('engine_'.length))}`;
      if (type.startsWith('monitor_'))
        return `Monitor ${humanizeTypeSuffix(type.slice('monitor_'.length))}`;
      if (type.startsWith('ci_')) return `CI ${humanizeTypeSuffix(type.slice('ci_'.length))}`;
      return humanizeTypeSuffix(type);
  }
}

function payloadKind(decision: PendingDecision): string | undefined {
  if (decision.payload && typeof decision.payload === 'object') {
    const kind = Reflect.get(decision.payload, 'kind');
    if (typeof kind === 'string') return kind;
  }
  return undefined;
}

function contextKind(decision: PendingDecision): string | undefined {
  if (decision.context && typeof decision.context === 'object') {
    const kind = Reflect.get(decision.context, 'kind');
    if (typeof kind === 'string') return kind;
  }
  return undefined;
}

function extractQuickActions(decision: PendingDecision): CopilotOpsDockQuickAction[] {
  if (isResultDecision(decision)) return [];
  if (COMPLEX_DECISION_TYPES.has(decision.type)) return [];
  const pKind = payloadKind(decision);
  if (pKind && COMPLEX_PAYLOAD_KINDS.has(pKind)) return [];
  if (contextKind(decision) === 'roadmap-promotion') return [];
  return decision.actions
    .filter((action) => SAFE_QUICK_ACTION_IDS.has(action.id.trim().toLowerCase()))
    .map((action) => ({
      id: action.id,
      label: action.label,
      style: action.style,
      ...(action.description ? { description: action.description } : {}),
    }));
}

export function buildCopilotDecisionAskPrompt(decision: PendingDecision): string {
  const parts = [
    `Decision "${decision.title}"`,
    `type: ${copilotOpsDecisionTypeLabel(decision.type)}`,
  ];
  if (decision.runMeta?.ticketOrPr) parts.push(`item: ${decision.runMeta.ticketOrPr}`);
  if (decision.runMeta?.runId) parts.push(`run: ${decision.runMeta.runId}`);
  if (decision.slotId) parts.push(`slot: ${decision.slotId}`);
  return `Review pending ${parts.join(' · ')} (decision ${decision.id}). Summarize the evidence, risks, and which action I should take before I decide.`;
}

export function buildCopilotRunAskPrompt(
  run: Pick<RunListRow, 'id' | 'project' | 'ticketOrPr' | 'status' | 'slotId'>,
  activeStep?: string,
): string {
  const parts = [`run ${run.id}`, `project: ${run.project}`];
  if (run.ticketOrPr) parts.push(`item: ${run.ticketOrPr}`);
  parts.push(`status: ${run.status}`);
  if (activeStep) parts.push(`step: ${activeStep}`);
  if (run.slotId) parts.push(`slot: ${run.slotId}`);
  return `Inspect ${parts.join(' · ')}. Give me a concise status update, any blockers or failures, and recommended next steps.`;
}

function activeStepForRun(steps: readonly RunStep[] | undefined): string | undefined {
  if (!steps?.length) return undefined;
  const running = steps.find((step) => step.status === 'running');
  if (running) return running.name;
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index];
    if (step?.status === 'failed') return step.name;
  }
  return undefined;
}

function timestampMs(iso: string | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function pluralize(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function buildCopilotOpsDockState({
  runs,
  decisions,
  workspaceAccess,
  runsStatus = 'ready',
  runsHasData = runsStatus === 'ready',
  runsError = runsStatus === 'error' || runsStatus === 'unsupported',
  decisionsStatus = 'ready',
  decisionsHasData = decisionsStatus === 'ready',
  decisionsError = decisionsStatus === 'error' || decisionsStatus === 'unsupported',
  filters,
  slotProjectMap,
}: CopilotOpsDockInput): CopilotOpsDockState | null {
  if (workspaceAccess !== 'farm') return null;

  const filterProjects = filters?.projects ?? [];
  const filterMachines = filters?.machines ?? [];

  const resolvedSlotProjects = new Map<string, string>(slotProjectMap ?? []);
  for (const run of runs) {
    if (run.slotId && run.project && !resolvedSlotProjects.has(run.slotId)) {
      resolvedSlotProjects.set(run.slotId, run.project);
    }
  }

  const evidenceOnly = evidenceOnlyDecisionIds(decisions);
  const actionableDecisions = decisions.filter(
    (decision) => !decision.resolvedAt && !evidenceOnly.has(decision.id),
  );
  const matchingDecisions = actionableDecisions.filter((decision) => {
    if (filterProjects.length > 0 && decision.slotId) {
      const project = resolvedSlotProjects.get(decision.slotId);
      if (project && !filterProjects.includes(project)) return false;
    }
    if (filterMachines.length > 0 && decision.slotId) {
      if (!filterMachines.includes(slotMachine(decision.slotId))) return false;
    }
    return true;
  });
  const filteredOutDecisionCount = actionableDecisions.length - matchingDecisions.length;

  const pendingDecisions: CopilotOpsDockDecisionItem[] = matchingDecisions
    .slice()
    .sort((a, b) => timestampMs(b.createdAt) - timestampMs(a.createdAt))
    .map((decision) => ({
      id: decision.id,
      ...(decision.runMeta?.runId ? { runId: decision.runMeta.runId } : {}),
      type: decision.type,
      typeLabel: copilotOpsDecisionTypeLabel(decision.type),
      title: decision.title,
      ...(decision.runMeta?.ticketOrPr ? { ticketOrPr: decision.runMeta.ticketOrPr } : {}),
      slotId: decision.slotId,
      createdAt: decision.createdAt,
      quickActions: extractQuickActions(decision),
      inspectHref: `#decisions?gate=${encodeURIComponent(decision.id)}`,
      askPrompt: buildCopilotDecisionAskPrompt(decision),
    }));

  const allActiveRuns = runs.filter((run) => isActiveListRun(run));
  const matchingActiveRuns = allActiveRuns.filter((run) => {
    if (filterProjects.length > 0 && !filterProjects.includes(run.project)) return false;
    if (filterMachines.length > 0 && run.slotId) {
      if (!filterMachines.includes(slotMachine(run.slotId))) return false;
    }
    return true;
  });
  const filteredOutRunCount = allActiveRuns.length - matchingActiveRuns.length;

  const sortedActiveRuns = matchingActiveRuns.slice().sort((a, b) => {
    const rankA = ATTENTION_RUN_STATUS_RANK[a.status] ?? 99;
    const rankB = ATTENTION_RUN_STATUS_RANK[b.status] ?? 99;
    if (rankA !== rankB) return rankA - rankB;
    return timestampMs(b.updatedAt || b.createdAt) - timestampMs(a.updatedAt || a.createdAt);
  });

  const totalActiveRuns = sortedActiveRuns.length;
  const overflowRunCount = Math.max(0, totalActiveRuns - MAX_COPILOT_OPS_DOCK_RUNS);
  const activeRuns: CopilotOpsDockRunItem[] = sortedActiveRuns
    .slice(0, MAX_COPILOT_OPS_DOCK_RUNS)
    .map((run) => {
      const activeStep = activeStepForRun(run.steps);
      return {
        id: run.id,
        shortId: run.id.slice(0, 8),
        project: run.project,
        ticketOrPr: run.ticketOrPr,
        status: run.status,
        needsAttention: ATTENTION_RUN_STATUS_RANK[run.status] !== undefined,
        slotId: run.slotId,
        ...(activeStep ? { activeStep } : {}),
        runHref: `#runs?run=${encodeURIComponent(run.id)}`,
        askPrompt: buildCopilotRunAskPrompt(run, activeStep),
      };
    });

  const runsUnavailable =
    (runsStatus === 'error' || runsStatus === 'unsupported' || runsError) && !runsHasData;
  const decisionsUnavailable =
    (decisionsStatus === 'error' || decisionsStatus === 'unsupported' || decisionsError) &&
    !decisionsHasData;
  const bothSucceeded =
    runsStatus === 'ready' && decisionsStatus === 'ready' && !runsError && !decisionsError;

  const readState: CopilotOpsDockReadState =
    runsUnavailable || decisionsUnavailable ? 'error' : bothSucceeded ? 'ready' : 'loading';

  const isEmpty = pendingDecisions.length === 0 && totalActiveRuns === 0;
  const hasAttention = pendingDecisions.length > 0 || activeRuns.some((run) => run.needsAttention);
  const decisionPillLabel = pluralize(pendingDecisions.length, 'decision', 'decisions');
  const runPillLabel = pluralize(totalActiveRuns, 'active run', 'active runs');
  const hiddenTotal = filteredOutDecisionCount + filteredOutRunCount;

  let summaryLabel: string;
  if (!isEmpty) {
    summaryLabel =
      pendingDecisions.length > 0 ? `${decisionPillLabel} · ${runPillLabel}` : runPillLabel;
  } else if (readState === 'error') {
    summaryLabel = 'Status unavailable';
  } else if (readState === 'loading') {
    summaryLabel = 'Checking…';
  } else if (hiddenTotal > 0) {
    summaryLabel = `All clear in filter · ${hiddenTotal} hidden`;
  } else {
    summaryLabel = 'All clear · 0 active runs';
  }

  return {
    pendingDecisions,
    activeRuns,
    totalActiveRuns,
    overflowRunCount,
    filteredOutDecisionCount,
    filteredOutRunCount,
    readState,
    hasAttention,
    isEmpty,
    summaryLabel,
    decisionPillLabel,
    runPillLabel,
  };
}
