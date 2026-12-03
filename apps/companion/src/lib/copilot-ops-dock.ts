import {
  isActiveListRun,
  type PendingDecision,
  type RunListRow,
  type RunStatus,
  type RunStep,
} from '@farmslot/protocol';
import { evidenceOnlyDecisionIds, isResultDecision } from '@farmslot/review-dispatch';

export const MAX_COMPANION_OPS_DOCK_RUNS = 5;

const ATTENTION_RUN_STATUS_RANK: Partial<Record<RunStatus, number>> = {
  'needs-decision': 0,
  'human-gating': 1,
  blocked: 2,
  'review-failed': 3,
  failed: 4,
};

export interface QueuedCompanionCopilotDraft {
  text: string;
  preserveExisting?: boolean;
}

let pendingNativeDraft:
  | { text: string; scope: string; sessionId?: string; preserveExisting?: boolean }
  | undefined;

/**
 * Keeps a one-shot Co-Pilot Ask draft in memory (never in route URL params) until an
 * operator opens a native conversation in the same authority scope (and target session when set).
 */
export function queueCompanionCopilotDraft(
  text: string,
  scope = '',
  options?: { preserveExisting?: boolean; sessionId?: string },
): void {
  const trimmed = text.trim();
  if (!trimmed) return;
  pendingNativeDraft = {
    text: trimmed,
    scope,
    ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
    ...(options?.preserveExisting ? { preserveExisting: true } : {}),
  };
}

/** Consumes the queued Ask draft entry once if it matches the current authority scope and session. */
export function takeCompanionCopilotDraftEntry(
  scope = '',
  sessionId?: string,
): QueuedCompanionCopilotDraft | undefined {
  if (!pendingNativeDraft) return undefined;
  const current = pendingNativeDraft;
  pendingNativeDraft = undefined;
  if (current.scope !== scope) return undefined;
  if (current.sessionId && current.sessionId !== sessionId) return undefined;
  return {
    text: current.text,
    ...(current.preserveExisting ? { preserveExisting: true } : {}),
  };
}

/** Consumes the queued Ask draft text once if it matches the current authority scope. */
export function takeCompanionCopilotDraft(scope = ''): string | undefined {
  return takeCompanionCopilotDraftEntry(scope)?.text;
}

/** Clears any queued Ask draft (e.g. on account or authority epoch change). */
export function clearCompanionCopilotDraft(): void {
  pendingNativeDraft = undefined;
}

export interface CompanionOpsDockDecisionItem {
  id: string;
  runId?: string;
  type: string;
  typeLabel: string;
  title: string;
  ticketOrPr?: string;
  slotId: string | null;
  createdAt: string;
  isResultDecision: boolean;
  decisionKind?: string;
}

export interface CompanionOpsDockRunItem {
  id: string;
  shortId: string;
  project: string;
  ticketOrPr: string;
  status: RunStatus;
  needsAttention: boolean;
  slotId: string | null;
  activeStep?: string;
}

export interface CompanionCopilotOpsDockState {
  pendingDecisions: CompanionOpsDockDecisionItem[];
  activeRuns: CompanionOpsDockRunItem[];
  totalActiveRuns: number;
  overflowRunCount: number;
  summaryLabel: string;
  hasAttention: boolean;
  isEmpty: boolean;
}

export type CompanionOpsDockDecisionInput = PendingDecision & { resolvedAt?: string };

export interface CompanionCopilotOpsDockInput {
  runs: readonly RunListRow[];
  decisions: readonly CompanionOpsDockDecisionInput[];
}

export type OpsDockAskTarget =
  | {
      kind: 'decision';
      decision: Pick<
        CompanionOpsDockDecisionItem,
        'id' | 'runId' | 'typeLabel' | 'title' | 'ticketOrPr' | 'slotId'
      >;
    }
  | {
      kind: 'run';
      run: Pick<
        CompanionOpsDockRunItem,
        'id' | 'project' | 'ticketOrPr' | 'status' | 'slotId' | 'activeStep'
      >;
    };

function humanizeTypeSuffix(value: string): string {
  return value
    .split('_')
    .filter(Boolean)
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join(' ');
}

export function companionOpsDecisionTypeLabel(type: string): string {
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

function decisionPayloadKind(decision: PendingDecision): string | undefined {
  if (decision.payload && typeof decision.payload === 'object') {
    const kind = Reflect.get(decision.payload, 'kind');
    if (typeof kind === 'string') return kind;
  }
  return undefined;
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

export function buildCompanionCopilotOpsDock({
  runs,
  decisions,
}: CompanionCopilotOpsDockInput): CompanionCopilotOpsDockState {
  const evidenceOnly = evidenceOnlyDecisionIds(decisions);
  const pendingDecisions: CompanionOpsDockDecisionItem[] = decisions
    .filter((decision) => !decision.resolvedAt && !evidenceOnly.has(decision.id))
    .slice()
    .sort((a, b) => timestampMs(b.createdAt) - timestampMs(a.createdAt))
    .map((decision) => {
      const kind = decisionPayloadKind(decision);
      return {
        id: decision.id,
        ...(decision.runMeta?.runId ? { runId: decision.runMeta.runId } : {}),
        type: decision.type,
        typeLabel: companionOpsDecisionTypeLabel(decision.type),
        title: decision.title,
        ...(decision.runMeta?.ticketOrPr ? { ticketOrPr: decision.runMeta.ticketOrPr } : {}),
        slotId: decision.slotId,
        createdAt: decision.createdAt,
        isResultDecision: isResultDecision(decision),
        ...(kind ? { decisionKind: kind } : {}),
      };
    });

  const sortedActiveRuns = runs
    .filter((run) => isActiveListRun(run))
    .slice()
    .sort((a, b) => {
      const rankA = ATTENTION_RUN_STATUS_RANK[a.status] ?? 99;
      const rankB = ATTENTION_RUN_STATUS_RANK[b.status] ?? 99;
      if (rankA !== rankB) return rankA - rankB;
      return timestampMs(b.updatedAt || b.createdAt) - timestampMs(a.updatedAt || a.createdAt);
    });

  const totalActiveRuns = sortedActiveRuns.length;
  const overflowRunCount = Math.max(0, totalActiveRuns - MAX_COMPANION_OPS_DOCK_RUNS);
  const activeRuns: CompanionOpsDockRunItem[] = sortedActiveRuns
    .slice(0, MAX_COMPANION_OPS_DOCK_RUNS)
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
      };
    });

  const isEmpty = pendingDecisions.length === 0 && totalActiveRuns === 0;
  const hasAttention = pendingDecisions.length > 0 || activeRuns.some((run) => run.needsAttention);

  const decisionText = `${pendingDecisions.length} ${
    pendingDecisions.length === 1 ? 'decision' : 'decisions'
  }`;
  const activeText = `${totalActiveRuns} active`;
  const summaryLabel = isEmpty
    ? 'All clear'
    : pendingDecisions.length > 0 && totalActiveRuns > 0
      ? `${decisionText} · ${activeText}`
      : pendingDecisions.length > 0
        ? decisionText
        : activeText;

  return {
    pendingDecisions,
    activeRuns,
    totalActiveRuns,
    overflowRunCount,
    summaryLabel,
    hasAttention,
    isEmpty,
  };
}

export function buildOpsDockAskPrompt(target: OpsDockAskTarget): string {
  if (target.kind === 'decision') {
    const { decision } = target;
    const parts = [`"${decision.title}"`, `type: ${decision.typeLabel}`];
    if (decision.ticketOrPr) parts.push(`item: ${decision.ticketOrPr}`);
    if (decision.runId) parts.push(`run: ${decision.runId}`);
    if (decision.slotId) parts.push(`slot: ${decision.slotId}`);
    return `Review pending decision ${parts.join(' · ')} (${decision.id}). Summarize the evidence and recommend which action I should take before I decide.`;
  }
  const { run } = target;
  const parts = [`run ${run.id}`, `project: ${run.project}`];
  if (run.ticketOrPr) parts.push(`item: ${run.ticketOrPr}`);
  parts.push(`status: ${run.status}`);
  if (run.activeStep) parts.push(`step: ${run.activeStep}`);
  if (run.slotId) parts.push(`slot: ${run.slotId}`);
  return `Inspect ${parts.join(' · ')}. Give me a concise status update, any blockers, and recommended next steps.`;
}
