// PR watch evaluation: merge and CI settlement, plus once-per-revision monitoring signals.
import {
  NATIVE_SESSION_WATCH_LIMITS,
  type NativeSessionPrWatchTrigger,
  type NativeSessionWatchSpec,
  type PRMonitorSignal,
  watchesPrSignals,
} from '@farmslot/protocol';

import type { WatchPrSnapshot, WatchTriggerHit } from './session-watch-triggers.js';
import type { StoredSessionWatch } from './session-watches-store.js';

type PrSpec = Extract<NativeSessionWatchSpec, { kind: 'pr' }>;

const SIGNAL_TRIGGERS: Partial<Record<PRMonitorSignal['kind'], NativeSessionPrWatchTrigger>> = {
  feedback: 'feedback',
  review: 'changes-requested',
  conflict: 'conflict',
};
const CI_KEY = 'ci';
/** Comment links named in one wake; the rest are counted. */
const MAX_COMMENT_LINKS = 3;

const signalKey = (signal: PRMonitorSignal) => `${signal.kind}:${signal.key}`;

function summarizeCheckBuckets(buckets: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const bucket of buckets) counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  return [...counts.entries()].map(([bucket, count]) => `${count} ${bucket}`).join(', ');
}

/** Comment text is third-party input, so a wake links to comments and never quotes them. */
function describeFeedback(comments: readonly PRMonitorSignal[]): string {
  const links = comments.slice(0, MAX_COMMENT_LINKS).map((comment) => comment.url);
  const more = comments.length - links.length;
  const count = `${comments.length} new or edited review comment${comments.length === 1 ? '' : 's'}`;
  return `${count}: ${links.join(' ')}${more > 0 ? ` and ${more} more` : ''}`;
}

/** Watched signals whose revision was not delivered; an outdated observation has none. */
function freshSignals(
  watch: StoredSessionWatch,
  spec: PrSpec,
  pr: WatchPrSnapshot,
  delivered: Record<string, string>,
): PRMonitorSignal[] {
  if ((pr.signalsAt ?? '') < (watch.signalsAt ?? '')) return [];
  return (pr.signals ?? []).filter((signal) => {
    const trigger = SIGNAL_TRIGGERS[signal.kind];
    return trigger && spec.on.includes(trigger) && delivered[signalKey(signal)] !== signal.revision;
  });
}

/** Wakes once per undelivered revision; the delivered revisions commit with the wake. */
function signalHit(
  watch: StoredSessionWatch,
  spec: PrSpec,
  pr: WatchPrSnapshot,
  ciSettled: string | undefined,
  nowMs: number,
): WatchTriggerHit | undefined {
  const { [CI_KEY]: settled, ...others } = watch.deliveredSignals ?? {};
  // Checks running again forget the last settlement: a rerun can end with identical rows.
  const rerunning = settled !== undefined && Boolean(pr.buckets?.includes('pending'));
  const delivered = rerunning ? others : (watch.deliveredSignals ?? {});
  const fresh = freshSignals(watch, spec, pr, delivered);
  const comments = fresh.filter((signal) => signal.kind === 'feedback');
  const urgent = fresh.filter((signal) => signal.kind !== 'feedback');
  const ci = ciSettled && pr.ciRevision && delivered[CI_KEY] !== pr.ciRevision ? ciSettled : '';
  const commentOnly = urgent.length === 0 && !ci;
  // Comments held back by the pause stay undelivered; the next other signal carries them.
  if (commentOnly && (comments.length === 0 || watch.feedbackPausedAt))
    return rerunning ? { final: false, patch: { deliveredSignals: delivered } } : undefined;

  const parts = urgent.map((signal) => `${signal.summary} (${signal.url})`);
  if (comments.length > 0) parts.push(describeFeedback(comments));
  if (ci) parts.push(ci);
  const commentOnlyWakes = commentOnly ? (watch.commentOnlyWakes ?? 0) + 1 : 0;
  const pausing = commentOnlyWakes >= NATIVE_SESSION_WATCH_LIMITS.maxCommentOnlyWakes;
  if (pausing)
    parts.push(
      `feedback wakes are now paused after ${commentOnlyWakes} comment-only wakes in a row; another watched PR signal resumes them, or cancel and create the watch again`,
    );
  return {
    reason: `PR ${spec.repo}#${spec.number}: ${parts.join('; ')}`,
    final: false,
    patch: {
      commentOnlyWakes,
      ...(fresh.length > 0 ? { signalsAt: pr.signalsAt } : {}),
      feedbackPausedAt: pausing ? new Date(nowMs).toISOString() : undefined,
      deliveredSignals: {
        ...delivered,
        ...Object.fromEntries(fresh.map((signal) => [signalKey(signal), signal.revision])),
        ...(ci && pr.ciRevision ? { [CI_KEY]: pr.ciRevision } : {}),
      },
    },
  };
}

export function evaluatePrTrigger(
  watch: StoredSessionWatch,
  spec: PrSpec,
  pr: WatchPrSnapshot,
  nowMs: number,
): WatchTriggerHit | undefined {
  const ref = `PR ${spec.repo}#${spec.number}`;
  const state = pr.state.toUpperCase();
  // A merged or closed PR never settles again, so every watch on it ends here.
  if (state === 'MERGED') return { reason: `${ref} merged`, final: true };
  if (state === 'CLOSED') return { reason: `${ref} closed without merging`, final: true };
  const buckets = pr.buckets ?? [];
  const ciSettled =
    spec.on.includes('ci-settled') &&
    buckets.length > 0 &&
    !buckets.some((bucket) => bucket === 'pending')
      ? `CI settled (${summarizeCheckBuckets(buckets)})`
      : undefined;
  if (watchesPrSignals(spec)) return signalHit(watch, spec, pr, ciSettled, nowMs);
  return ciSettled ? { reason: `${ref} ${ciSettled}`, final: true } : undefined;
}
