import {
  type DecisionAction,
  type DecisionListResult,
  type FleetStatusResult,
  formatDecisionTypeLabel,
  type GatewayWorkspaceAccess,
  isActiveListRun,
  MAX_OPS_DOCK_RUNS,
  Methods,
  type OpsDockActiveRunSummary,
  type PendingDecision,
  readDecisionRecordKind,
  type RunListResult,
  type RunListRow,
  selectOpsDockActiveRuns,
  sortOpsDockDecisions,
} from '@farmslot/protocol';
import {
  type ResourceQuery,
  resourceQuery,
  type ResourceQueryStatus,
} from '@farmslot/protocol/client-cache';
import { evidenceOnlyDecisionIds, isResultDecision } from '@farmslot/review-dispatch';

export const MAX_COPILOT_OPS_DOCK_RUNS = MAX_OPS_DOCK_RUNS;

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

export interface CopilotOpsDockRunItem extends OpsDockActiveRunSummary {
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
  workspaceAccess: GatewayWorkspaceAccess;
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

export const copilotOpsDecisionTypeLabel = formatDecisionTypeLabel;

function extractQuickActions(decision: PendingDecision): CopilotOpsDockQuickAction[] {
  if (isResultDecision(decision)) return [];
  if (COMPLEX_DECISION_TYPES.has(decision.type)) return [];
  const pKind = readDecisionRecordKind(decision.payload);
  if (pKind && COMPLEX_PAYLOAD_KINDS.has(pKind)) return [];
  if (readDecisionRecordKind(decision.context) === 'roadmap-promotion') return [];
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

  const pendingDecisions: CopilotOpsDockDecisionItem[] = sortOpsDockDecisions(
    matchingDecisions,
  ).map((decision) => ({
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

  const {
    activeRuns: selectedActiveRuns,
    totalActiveRuns,
    overflowRunCount,
  } = selectOpsDockActiveRuns(matchingActiveRuns, MAX_COPILOT_OPS_DOCK_RUNS);
  const activeRuns: CopilotOpsDockRunItem[] = selectedActiveRuns.map((run) => ({
    ...run,
    runHref: `#sessions?kind=run&run=${encodeURIComponent(run.id)}`,
    askPrompt: buildCopilotRunAskPrompt(run, run.activeStep),
  }));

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
