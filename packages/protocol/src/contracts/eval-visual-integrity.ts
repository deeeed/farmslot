/** Which side of the fix a recipe folder recorded. */
export type EvalVisualPhase = 'baseline' | 'after';

export const EVAL_VISUAL_REJECTION_REASONS = [
  'sub_1s_clip',
  'lock_screen_only',
  'timeout_or_error_frame',
  'dirty_baseline',
  'unreadable_media',
] as const;
export type EvalVisualRejectionReason = (typeof EVAL_VISUAL_REJECTION_REASONS)[number];

/** Shorter videos show no behavior. */
export const EVAL_MIN_VIDEO_DURATION_MS = 1000;

/** Result of the gateway's deterministic checks on one image or video. */
export interface EvalVisualIntegrity {
  status: 'valid' | 'rejected';
  /** Present, and never empty, when `status` is `rejected`. */
  reasons?: EvalVisualRejectionReason[];
  /** Measured length of a video, when one could be read. */
  durationMs?: number;
  /** What the check saw, such as the failing sidecar or the crash symbol. */
  detail?: string;
}

/** Optional gateway-derived fields of one eval media entry. */
export interface EvalMediaIntegrityFields {
  /** Set when the artifact path names a baseline or after recipe folder. */
  phase?: EvalVisualPhase;
  /** Absent on media captured before these checks existed, and on reference media. */
  visualIntegrity?: EvalVisualIntegrity;
}

const REASONS: ReadonlySet<unknown> = new Set(EVAL_VISUAL_REJECTION_REASONS);

export function isEvalVisualPhase(value: unknown): value is EvalVisualPhase {
  return value === 'baseline' || value === 'after';
}

export function isEvalVisualIntegrity(value: unknown): value is EvalVisualIntegrity {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { status, reasons, durationMs, detail } = value as Record<string, unknown>;
  const reasonsMatchStatus =
    status === 'rejected'
      ? Array.isArray(reasons) && reasons.length > 0 && reasons.every((item) => REASONS.has(item))
      : status === 'valid' && reasons === undefined;
  return (
    reasonsMatchStatus &&
    (durationMs === undefined ||
      (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0)) &&
    (detail === undefined || typeof detail === 'string')
  );
}

export function hasEvalMediaIntegrityFields(value: Record<string, unknown>): boolean {
  return (
    (value.phase === undefined || isEvalVisualPhase(value.phase)) &&
    (value.visualIntegrity === undefined || isEvalVisualIntegrity(value.visualIntegrity))
  );
}

/** `visualEvidence` never holds a rejected entry; `rejectedVisualEvidence` holds nothing else. */
export function hasSeparatedVisualEvidence(
  value: Record<string, unknown>,
  isMedia: (entry: unknown) => entry is EvalMediaIntegrityFields,
): boolean {
  const { visualEvidence, rejectedVisualEvidence: rejected = [] } = value;
  return (
    Array.isArray(visualEvidence) &&
    visualEvidence.every(
      (entry) => isMedia(entry) && entry.visualIntegrity?.status !== 'rejected',
    ) &&
    Array.isArray(rejected) &&
    rejected.every((entry) => isMedia(entry) && entry.visualIntegrity?.status === 'rejected')
  );
}
