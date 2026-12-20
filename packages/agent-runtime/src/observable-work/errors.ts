/** Exit codes of the reference interface (Observable Work Spec v1 §9). */
export const OBSERVABLE_WORK_EXIT_CODES = {
  invalid: 2,
  conflict: 3,
  busy: 4,
  io: 5,
  /** `wait` ran out of time before its condition held; nothing was written. */
  timeout: 6,
} as const;

export type ObservableWorkErrorKind = keyof typeof OBSERVABLE_WORK_EXIT_CODES;

export interface ObservableWorkErrorDetails {
  id?: string;
  /** The published `seq` a caller must read before it decides what to do next. */
  currentSeq?: number;
  issues?: string[];
  /** `prove` already ran the command and stored this evidence; link it rather than run again. */
  proof?: { format: string; digest: string };
}

/** A refused, failed or uncertain operation. `conflict` also covers edits the rules refuse. */
export class ObservableWorkError extends Error {
  override readonly name = 'ObservableWorkError';
  readonly code: string;
  readonly exitCode: number;

  constructor(
    readonly kind: ObservableWorkErrorKind,
    message: string,
    readonly details: ObservableWorkErrorDetails = {},
    /** The rename may have happened: read the unit before acting, never repeat the write. */
    readonly commitUnknown = false,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.code = `WORK_${kind.toUpperCase()}`;
    this.exitCode = OBSERVABLE_WORK_EXIT_CODES[kind];
  }
}

export const invalid = (message: string, details?: ObservableWorkErrorDetails) =>
  new ObservableWorkError('invalid', message, details);
export const refused = (message: string, details?: ObservableWorkErrorDetails) =>
  new ObservableWorkError('conflict', message, details);

export function errnoOf(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

/** Report a filesystem failure as exit 5; an error already classified passes through. */
export function ioFailure(what: string, error: unknown, commitUnknown = false): Error {
  if (error instanceof ObservableWorkError) return error;
  const reason = error instanceof Error ? error.message : String(error);
  return new ObservableWorkError('io', `${what}: ${reason}`, {}, commitUnknown, { cause: error });
}
