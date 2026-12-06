import {
  formatDecisionTypeLabel,
  isActiveListRun,
  MAX_OPS_DOCK_RUNS,
  type OpsDockActiveRunSummary,
  type PendingDecision,
  readDecisionRecordKind,
  type RunListRow,
  selectOpsDockActiveRuns,
  sortOpsDockDecisions,
} from '@farmslot/protocol';
import { evidenceOnlyDecisionIds, isResultDecision } from '@farmslot/review-dispatch';

export const MAX_COMPANION_OPS_DOCK_RUNS = MAX_OPS_DOCK_RUNS;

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

export type CompanionOpsDockRunItem = OpsDockActiveRunSummary;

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

export const companionOpsDecisionTypeLabel = formatDecisionTypeLabel;

export function buildCompanionCopilotOpsDock({
  runs,
  decisions,
}: CompanionCopilotOpsDockInput): CompanionCopilotOpsDockState {
  const evidenceOnly = evidenceOnlyDecisionIds(decisions);
  const pendingDecisions: CompanionOpsDockDecisionItem[] = sortOpsDockDecisions(
    decisions.filter((decision) => !decision.resolvedAt && !evidenceOnly.has(decision.id)),
  ).map((decision) => {
    const kind = readDecisionRecordKind(decision.payload);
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

  const { activeRuns, totalActiveRuns, overflowRunCount } = selectOpsDockActiveRuns(
    runs.filter((run) => isActiveListRun(run)),
    MAX_COMPANION_OPS_DOCK_RUNS,
  );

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
