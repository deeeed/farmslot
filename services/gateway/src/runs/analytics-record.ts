import {
  ANALYTICS_RECORD_SCHEMA_VERSION,
  deriveChecklistStepDurations,
  FAILURE_REASONS,
  type FailureReason,
  type HostLoadSnapshot,
  isHeldForResultDecision,
  isSuccessfulRun,
  type Run,
  type RunAnalyticsRecord,
  runDisplayTitle,
  type RunStep,
} from '@farmslot/protocol';

import { resolveUsageBilling } from '../runners/usage-billing.js';
import { checklistTimingContext, checklistTimingForAttempt } from '../tasks/checklist-timing.js';

import { buildRunUsage, type UsageBillingResolver } from './analytics-usage.js';

// Pure flattening of a terminal Run into one analytics sink record.

function stepDurationMs(step: RunStep): number | undefined {
  if (typeof step.durationMs === 'number') return step.durationMs;
  if (step.startedAt && step.completedAt) {
    const d = Date.parse(step.completedAt) - Date.parse(step.startedAt);
    return Number.isFinite(d) && d >= 0 ? d : undefined;
  }
  return undefined;
}

export function hostFromSlotId(slotId: string | null): string {
  if (!slotId) return 'unknown';
  const machine = slotId.split('-')[0];
  return machine || 'unknown';
}

export const round2 = (n: number): number => Math.round(n * 100) / 100;

/** The step a non-done run was sitting on: an explicitly failed step, else the last running one. */
function failingStep(run: Run): string | null {
  const steps = run.steps ?? [];
  const failed = steps.find((s) => s.status === 'failed');
  if (failed) return failed.name;
  const running = [...steps].reverse().find((s) => s.status === 'running');
  return running ? running.name : null;
}

const REASON_PATTERNS: ReadonlyArray<[RegExp, FailureReason]> = [
  [/merge|conflict/i, 'merge-conflict'],
  [/metro/i, 'metro-timeout'],
  [/cdp|chrome|devtools/i, 'cdp-timeout'],
  [/yarn|npm|install|lockfile|dependenc/i, 'dep-install'],
  [/auth|login|keychain|credential/i, 'auth'],
  [/typecheck|tsc|type error|type-check/i, 'type'],
  [/lint/i, 'lint'],
  [/\btest\b|jest|vitest|spec/i, 'test'],
  [/\bci\b|workflow|check failed/i, 'ci-flake'],
  [/timeout|timed out|deadline/i, 'timeout'],
];

/**
 * Best-effort failure cause for a non-`done` terminal run. Phase 2 sets an explicit
 * `failureReason` on the failing step's outputs; this keyword classifier is the fallback
 * for runs where no explicit reason was recorded (including all backfilled history).
 */
function classifyFailureReason(run: Run, failedStep: string | null): FailureReason {
  if (run.status === 'cancelled') return 'operator-cancelled';
  // Explicit reason recorded on the failing step wins over heuristics — but only if it's a known
  // code, so a stray string in step outputs can't escape the normalized enum.
  const explicit = (run.steps ?? []).find((s) => s.name === failedStep)?.outputs?.failureReason;
  if (typeof explicit === 'string' && (FAILURE_REASONS as readonly string[]).includes(explicit)) {
    return explicit as FailureReason;
  }
  const haystack = `${run.error ?? ''} ${failedStep ?? ''}`;
  for (const [pattern, reason] of REASON_PATTERNS) {
    if (pattern.test(haystack)) return reason;
  }
  return 'unknown';
}

function reviewLoopCount(run: Run): number | null {
  const attempts = (run.steps ?? []).find((s) => s.name === 'review')?.outputs?.attempts;
  return Array.isArray(attempts) ? attempts.length : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function ciOutputs(run: Run): {
  result: string | null;
  pollCount: number | null;
  inlineFix: number | null;
} {
  const o = (run.steps ?? []).find((s) => s.name === 'ci-watch')?.outputs;
  if (!o) return { result: null, pollCount: null, inlineFix: null };
  return {
    result: typeof o.result === 'string' ? o.result : null,
    pollCount: numberOrNull(o.pollCount),
    inlineFix: numberOrNull(o.inlineFixAttempts),
  };
}

function hostLoadFromRun(run: Run): HostLoadSnapshot | null {
  const raw = (run.steps ?? []).find((s) => s.name === 'prepare')?.outputs?.hostLoad;
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (numberOrNull(r.load1) == null) return null;
  return {
    load1: r.load1 as number,
    freeMemPct: typeof r.freeMemPct === 'number' ? r.freeMemPct : 0,
    activeRunsOnHost: typeof r.activeRunsOnHost === 'number' ? r.activeRunsOnHost : 0,
  };
}

function humanReviewersRequestingChanges(run: Run): number | null {
  const retro = (run.decisions ?? []).find((d) => d.payload?.kind === 'retrospective')?.payload;
  if (retro && retro.kind === 'retrospective') {
    return numberOrNull(retro.commentsTriageSummary?.humanReviewersRequestingChanges);
  }
  return null;
}

function templateKey(run: Run): string | null {
  const p = run.templateProvenance;
  if (!p) return null;
  return `${p.templateName}@${p.templateVariant ?? 'default'}`;
}

/**
 * Worker session tokens for this run, attributed to the model that actually ran
 * (`actualModel` over the dispatched `model` — fast-mode can swap them). `total`
 * is null when the runner reported no usage; `byModel` is empty in that case.
 */
function workerTokens(run: Run): { total: number | null; byModel: Record<string, number> } {
  const total = numberOrNull(run.metrics?.sessionTotalTokens);
  if (total == null || total <= 0) return { total, byModel: {} };
  const model = run.metrics?.actualModel ?? run.metrics?.model ?? 'unknown';
  return { total, byModel: { [model]: total } };
}

/** Flatten a terminal Run into a compact analytics record. Pure — no I/O. */
export function buildAnalyticsRecord(
  run: Run,
  opts?: {
    backfilled?: boolean;
    resolveBilling?: UsageBillingResolver;
    /** Runs of the same family, so a shared conversation is counted once across them. */
    familyRuns?: readonly Run[];
  },
): RunAnalyticsRecord {
  const steps = (run.steps ?? []).map((s) => ({
    name: s.name,
    status: s.status,
    startedAt: s.startedAt,
    completedAt: s.completedAt,
    durationMs: stepDurationMs(s),
  }));

  const wallMs =
    run.completedAt && run.createdAt
      ? Math.max(0, Date.parse(run.completedAt) - Date.parse(run.createdAt))
      : null;
  const stepSum = steps.reduce(
    (acc, s) => acc + (s.durationMs && s.durationMs > 0 ? s.durationMs : 0),
    0,
  );
  const idleMs = wallMs != null ? Math.max(0, wallMs - stepSum) : null;

  // Neither an accepted nor a closed result is a failure (ADR-065 Amendment 7).
  const resultDecision =
    run.resultDecisionReceipt?.action === 'accept-result'
      ? 'accepted'
      : run.resultDecisionReceipt?.action === 'close-result'
        ? 'closed'
        : null;
  // A run held for its decision is not a failure either.
  const notFailed =
    run.metrics?.outcome === 'unjudged' ||
    isSuccessfulRun(run) ||
    resultDecision ||
    isHeldForResultDecision(run);
  const failedStep = notFailed ? null : failingStep(run);
  const failureReason = notFailed ? null : classifyFailureReason(run, failedStep);
  const ci = ciOutputs(run);
  const tokens = workerTokens(run);
  const usage = buildRunUsage(run, opts?.resolveBilling ?? resolveUsageBilling, opts?.familyRuns);
  const worker = checklistTimingContext(run, 'CHECKLIST.md');
  const startedAt = worker?.attemptStartedAt ?? worker?.startedAt;
  const checklistSteps = deriveChecklistStepDurations(
    checklistTimingForAttempt(run.metrics?.checklistTiming, startedAt),
    startedAt,
  );

  return {
    schemaVersion: ANALYTICS_RECORD_SCHEMA_VERSION,
    kind: 'run',
    // Deterministic fallback chain (no new Date() — keeps this builder pure). updatedAt is
    // always set on a real Run, so this never produces an empty ts in practice.
    ts: run.completedAt ?? run.updatedAt ?? run.createdAt,
    runId: run.id,
    familyId: run.familyId,
    project: run.project,
    host: hostFromSlotId(run.slotId),
    slotId: run.slotId,
    flowType: run.flowType,
    lane: run.lane,
    variant: run.variant ?? null,
    runner: run.metrics?.runner ?? null,
    model: run.metrics?.model ?? null,
    status: run.status,
    outcome: run.metrics?.outcome ?? null,
    failedStep,
    failureReason,
    resultDecision,
    steps,
    ...(checklistSteps.length ? { checklistSteps } : {}),
    wallMs,
    idleMs,
    nudgeCount: run.metrics?.nudgeCount ?? 0,
    reviewLoops: reviewLoopCount(run),
    ciResult: ci.result,
    ciPollCount: ci.pollCount,
    ciInlineFixAttempts: ci.inlineFix,
    humanReviewersRequestingChanges: humanReviewersRequestingChanges(run),
    hostLoad: hostLoadFromRun(run),
    totalTokens: tokens.total,
    tokensByModel: tokens.byModel,
    templateKey: templateKey(run),
    title: runDisplayTitle(run).title,
    ...(usage ? { usage } : {}),
    ...(opts?.backfilled ? { backfilled: true } : {}),
  };
}
