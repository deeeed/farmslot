import { isRecord } from '../recipe/common.js';
import type { WorkerOperatorWait } from '../transport/signal.js';

import { reviewPublicationPending } from './review-publication.js';
import type { RunGatePrerequisiteReason, RunGateReadiness } from './run-gate-readiness.js';
import type { Run, RunStatus, RunStep, RunStepStatus } from './runs.js';
import { QUEUED_FOR_SLOT_LABEL, runSlotQueueWait, slotQueueWaitLabel } from './slot-queue-wait.js';

/** A step as the clients show it: `blocked` marks the step a blocked run stopped at. */
export type RunStepDisplayStatus = RunStepStatus | 'blocked';

export interface RunLifecycleView {
  status: RunStatus;
  label: string;
  activityLabel?: string;
  tone: 'ok' | 'running' | 'warn' | 'fail' | 'muted';
  gateLabel?: string;
  canAdvance: boolean;
  reasons: readonly RunGatePrerequisiteReason[];
}

const labels: Record<RunStatus, string> = {
  created: 'Created',
  grading: 'Grading',
  'writing-task': 'Writing task',
  'slot-finding': 'Finding slot',
  preparing: 'Preparing',
  dispatching: 'Dispatching',
  monitoring: 'Working',
  reviewing: 'Reviewing',
  fixing: 'Fixing',
  'review-failed': 'Review failed',
  reconciling: 'Reconciling',
  completing: 'Completing',
  'human-gating': 'Awaiting decision',
  'needs-decision': 'Needs decision',
  'ci-watching': 'Watching CI',
  paused: 'Paused',
  done: 'Done',
  blocked: 'Blocked',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

export const HUMAN_GATE_DECISION_TYPE = 'engine_human_gate';

const NEEDS_YOUR_DECISION = 'Needs your decision';
const WAITING_FOR_POSTING_DECISION = 'Waiting for posting decision';

interface RunDecisionWait {
  kind: 'human' | 'posting';
  label: string;
  reason?: string;
}

/** The fields of a run decision the lifecycle view reads. */
export type GateDecisionFields = {
  type: string;
  resolvedAt?: string;
  payload?: unknown;
  actions?: readonly { id: string }[];
};

/** The run's latest unresolved human gate, if any. */
export function openHumanGateDecision<D extends GateDecisionFields>(
  run: { decisions?: readonly D[] } | null | undefined,
): D | null {
  const decisions = run?.decisions ?? [];
  for (let index = decisions.length - 1; index >= 0; index -= 1) {
    const decision = decisions[index]!;
    if (decision.type === HUMAN_GATE_DECISION_TYPE && !decision.resolvedAt) return decision;
  }
  return null;
}

/**
 * A run that waits on a person: at its human gate ("Awaiting decision", also while a review it
 * requested is still running and its ready decision is already resolved), or blocked at an
 * open one. These are the runs the review queues show as waiting on a decision.
 */
export function awaitsHumanDecision(run: {
  status: RunStatus;
  decisions?: readonly GateDecisionFields[];
}): boolean {
  return run.status === 'human-gating' || gateDecisionWait(run) !== undefined;
}

/** A blocked run whose latest human gate is open: it waits at the gate, not on a fault. */
export function isBlockedAtOpenHumanGate(run: {
  status: RunStatus;
  decisions?: readonly GateDecisionFields[];
}): boolean {
  return run.status === 'blocked' && openHumanGateDecision(run) !== null;
}

/**
 * A run at its open human gate waits for a person's decision. The gateway marks it
 * blocked while the gate is not ready, which is not a fault: it reads as needing a
 * decision, with the gate's first readiness reason.
 */
function gateDecisionWait(run: {
  status: RunStatus;
  decisions?: readonly GateDecisionFields[];
}): RunDecisionWait | undefined {
  if (
    ['reconciling', 'human-gating', 'needs-decision', 'blocked'].includes(run.status) &&
    run.decisions?.some(
      (decision) => decision.type === 'engine_review_posting' && !decision.resolvedAt,
    )
  )
    return { kind: 'posting', label: WAITING_FOR_POSTING_DECISION };
  if (run.status !== 'blocked' && run.status !== 'human-gating') return undefined;
  const decision = openHumanGateDecision(run);
  if (!decision) return undefined;
  const reason = gateWaitReason(decision);
  return { kind: 'human', label: NEEDS_YOUR_DECISION, ...(reason ? { reason } : {}) };
}

/** A decision's readiness reasons, which of them the gate offers a remedy for, and its review budget. */
function gateReasons(decision: GateDecisionFields) {
  const payload = isRecord(decision.payload) ? decision.payload : undefined;
  const readiness = payload?.gateReadiness;
  const offered = new Set(decision.actions?.map((action) => action.id));
  const budget = isRecord(payload?.reviewRoundBudget) ? payload.reviewRoundBudget : undefined;
  return {
    reasons: isGateReadiness(readiness) ? readiness.reasons : [],
    actionable: (reason: RunGatePrerequisiteReason) =>
      !reason.actionId || offered.has(reason.actionId),
    spent: budget?.remaining === 0,
  };
}

/**
 * A reason whose remedy the gate does not offer keeps its finding, not the instruction:
 * with the review rounds spent it reads `Review rounds spent: N issues open`, otherwise
 * its first sentence. The gateway words its review-fix reason with it too.
 */
export function reasonWithoutRemedy(message: string, spent: boolean): string {
  if (spent) {
    const issues = /\d+ issues?/.exec(message)?.[0];
    return issues ? `Review rounds spent: ${issues} open` : 'Review rounds spent';
  }
  return message.split(/(?<=\.)\s/)[0] ?? message;
}

/**
 * The gate's reason a person can act on: the first readiness reason whose action the
 * gate offers. When that first reason's own remedy is not offered because the review
 * rounds are spent, it says so with the open issue count instead.
 */
export function gateWaitReason(decision: GateDecisionFields): string | undefined {
  const { reasons, actionable, spent } = gateReasons(decision);
  const [first] = reasons;
  if (!first || actionable(first)) return first?.message;
  if (spent) return reasonWithoutRemedy(first.message, true);
  return reasons.find(actionable)?.message ?? reasonWithoutRemedy(first.message, false);
}

/** The gate's readiness reasons as screens list them, by the same rule as gateWaitReason. */
export function gateDisplayReasons(decision: GateDecisionFields): RunGatePrerequisiteReason[] {
  const { reasons, actionable, spent } = gateReasons(decision);
  return reasons.map((reason) =>
    actionable(reason)
      ? reason
      : { ...reason, message: reasonWithoutRemedy(reason.message, spent) },
  );
}

/** The label for a finished review whose requested PR publication has not landed yet. */
export const PUBLISHING_REVIEW_LABEL = 'Publishing review';

/** A finished run's publication fields, when the caller has them. */
type PublicationFields = Partial<Pick<Run, 'prWork' | 'reviewPublication'>>;

function publishingReview(run: { status: RunStatus } & PublicationFields): boolean {
  return reviewPublicationPending({
    status: run.status,
    prWork: run.prWork,
    reviewPublication: run.reviewPublication,
  });
}

/**
 * A run's status as a badge shows it: a run at its open human gate needs a decision, a run
 * waiting for a busy slot is queued, and a finished review still posting to its PR reads as
 * publishing, never done.
 */
export function runDisplayStatus(
  run: {
    status: RunStatus;
    decisions?: readonly GateDecisionFields[];
  } & PublicationFields,
): string {
  if (runSlotQueueWait(run)) return QUEUED_FOR_SLOT_LABEL;
  return (
    gateDecisionWait(run)?.label ?? (publishingReview(run) ? PUBLISHING_REVIEW_LABEL : run.status)
  );
}

/** Both clients and the CLI present the gateway's state and prerequisite reasons. */
export function deriveRunLifecycleView(
  input: {
    status: RunStatus;
    gateReadiness?: unknown;
    waitingForOperator?: WorkerOperatorWait;
    error?: string | null;
    decisions?: readonly GateDecisionFields[];
  } & PublicationFields,
): RunLifecycleView {
  if (publishingReview(input))
    return {
      status: input.status,
      label: PUBLISHING_REVIEW_LABEL,
      activityLabel: PUBLISHING_REVIEW_LABEL,
      tone: 'running',
      canAdvance: false,
      reasons: [],
    };
  const queue = runSlotQueueWait(input);
  if (queue)
    return {
      status: input.status,
      label: QUEUED_FOR_SLOT_LABEL,
      activityLabel: slotQueueWaitLabel(queue),
      tone: 'muted',
      canAdvance: false,
      reasons: [],
    };
  const blockedReason = blockedRunReason(input.error);
  const gateWait = gateDecisionWait(input);
  const readiness = isGateReadiness(input.gateReadiness) ? input.gateReadiness : undefined;
  const canAdvance = readiness?.state === 'ready' && input.status === 'human-gating';
  const tone =
    input.status === 'done'
      ? 'ok'
      : input.status === 'failed'
        ? 'fail'
        : [
              'blocked',
              'paused',
              'review-failed',
              'reconciling',
              'needs-decision',
              'cancelled',
            ].includes(input.status)
          ? 'warn'
          : input.status === 'created'
            ? 'muted'
            : 'running';
  return {
    status: input.status,
    label: gateWait?.label ?? labels[input.status],
    ...(gateWait && (input.status === 'blocked' || gateWait.kind === 'posting')
      ? {
          activityLabel: gateWait.reason ? `${gateWait.label}: ${gateWait.reason}` : gateWait.label,
        }
      : input.status === 'blocked'
        ? { activityLabel: blockedReason ? `Blocked: ${blockedReason}` : labels.blocked }
        : input.waitingForOperator && ['monitoring', 'reviewing', 'fixing'].includes(input.status)
          ? {
              activityLabel:
                input.waitingForOperator.who === 'lead'
                  ? 'Waiting on the lead'
                  : `Waiting on operator: ${input.waitingForOperator.who}`,
            }
          : ['fixing', 'review-failed', 'reconciling', 'needs-decision'].includes(input.status)
            ? { activityLabel: labels[input.status] }
            : {}),
    tone,
    ...(readiness
      ? {
          gateLabel:
            readiness.state === 'ready'
              ? canAdvance
                ? 'Ready for decision'
                : labels[input.status]
              : readiness.state === 'collecting'
                ? 'Collecting prerequisites'
                : 'Prerequisites incomplete',
        }
      : {}),
    canAdvance,
    reasons: readiness?.reasons ?? [],
  };
}

/** A blocked run's reason on one line: the first non-empty line of its error. */
export function blockedRunReason(error?: string | null): string | undefined {
  return error
    ?.split('\n')
    .map((line) => line.trim())
    .find(Boolean);
}

/**
 * The status a client shows for a run's step. A cancelled run's unfinished steps
 * read as skipped. The engine records the step a blocked run stopped at as done
 * and every later step as skipped, which reads as a finished run, so that step
 * (the last one neither pending nor skipped) shows as blocked. A run waiting at its
 * open human gate keeps that step as it is.
 */
export function runStepDisplayStatus(
  run: {
    status: RunStatus;
    steps: readonly Pick<RunStep, 'name' | 'status'>[];
    decisions?: readonly GateDecisionFields[];
  },
  step: Pick<RunStep, 'name' | 'status'>,
): RunStepDisplayStatus {
  if (
    run.status === 'blocked' &&
    !isBlockedAtOpenHumanGate(run) &&
    step.name ===
      [...run.steps].reverse().find((s) => s.status !== 'pending' && s.status !== 'skipped')?.name
  )
    return 'blocked';
  if (run.status === 'cancelled' && (step.status === 'running' || step.status === 'pending'))
    return 'skipped';
  return step.status;
}

/**
 * A step's detail as clients show it: a blocked run's reason on the step it stopped
 * at, and the gate's readiness reason on a human gate that waits for a decision.
 */
export function runStepDisplayDetail(
  run: {
    status: RunStatus;
    steps: readonly Pick<RunStep, 'name' | 'status'>[];
    error?: string | null;
    decisions?: readonly GateDecisionFields[];
  },
  step: Pick<RunStep, 'name' | 'status' | 'detail'>,
): string | undefined {
  const gateWait = step.name === 'human-gate' && step.status === 'running' && gateDecisionWait(run);
  if (gateWait) return gateWait.reason ?? step.detail;
  return runStepDisplayStatus(run, step) === 'blocked'
    ? (blockedRunReason(run.error) ?? step.detail)
    : step.detail;
}

function isGateReadiness(value: unknown): value is RunGateReadiness {
  return (
    isRecord(value) &&
    ['collecting', 'not-ready', 'ready'].includes(String(value.state)) &&
    isRecord(value.identity) &&
    typeof value.identity.runId === 'string' &&
    typeof value.identity.generation === 'number' &&
    Array.isArray(value.reasons) &&
    value.reasons.every(
      (reason) =>
        isRecord(reason) &&
        typeof reason.code === 'string' &&
        typeof reason.message === 'string' &&
        ['deterministic', 'acceptance', 'evidence', 'review', 'lifecycle'].includes(
          String(reason.prerequisite),
        ),
    )
  );
}
