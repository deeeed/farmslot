import {
  type FamilyObservabilityRunSummary,
  type RetrospectivePayload,
  type RetrospectiveResolvedActionPresentation,
  retrospectiveResolvedActionPresentation,
  type RunDecision,
} from '@farmslot/protocol';

export function pendingRetrospectiveDecision(
  run: Pick<FamilyObservabilityRunSummary, 'decisions'>,
): RunDecision | null {
  return (
    run.decisions?.find((decision) => decision.type === 'retrospective' && !decision.resolvedAt) ??
    null
  );
}

/**
 * Latest resolved retrospective decision on a run. Prefers a non-superseded
 * resolution (e.g. `accept`, `batch-extracted`, `dismiss`, `rework`) over a
 * `superseded` entry when both exist on the same run.
 */
export function resolvedRetrospectiveDecision(
  run: Pick<FamilyObservabilityRunSummary, 'decisions'>,
): RunDecision | null {
  const resolved = (run.decisions ?? []).filter(
    (decision) => decision.type === 'retrospective' && Boolean(decision.resolvedAt),
  );
  if (!resolved.length) return null;
  const nonSuperseded = resolved.filter((decision) => decision.resolvedAction !== 'superseded');
  const pool = nonSuperseded.length ? nonSuperseded : resolved;
  return pool[pool.length - 1] ?? null;
}

export function retrospectiveResolutionPresentation(
  decision: Pick<RunDecision, 'resolvedAt' | 'resolvedAction'> | null | undefined,
): RetrospectiveResolvedActionPresentation | null {
  if (!decision?.resolvedAt) return null;
  return retrospectiveResolvedActionPresentation(decision.resolvedAction);
}

export function retrospectivePayload(
  decision: Pick<RunDecision, 'payload'> | null | undefined,
): RetrospectivePayload | undefined {
  const rawPayload = decision?.payload;
  return rawPayload && (rawPayload as RetrospectivePayload).kind === 'retrospective'
    ? (rawPayload as RetrospectivePayload)
    : undefined;
}

export function retrospectiveCiWatchLabel(payload: RetrospectivePayload): string | null {
  const ciWatch = payload.ciWatch;
  if (!ciWatch) return null;
  const result = ciWatch.result ?? 'unknown';
  return ciWatch.total != null ? `${result} · ${ciWatch.passed ?? 0}/${ciWatch.total}` : result;
}

export function retrospectiveCommentsSummary(payload: RetrospectivePayload): string | null {
  const summary = payload.commentsTriageSummary;
  if (!summary) return null;
  const pathSuffix = summary.actionablePaths?.length
    ? ` · paths: ${summary.actionablePaths.join(', ')}`
    : '';
  return `${summary.total} total · ${summary.real} REAL · ${summary.fixed} fixed${pathSuffix}`;
}
