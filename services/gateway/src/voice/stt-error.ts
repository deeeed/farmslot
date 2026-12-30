/** A refusal of the voice endpoint, with the status and code its caller sees. */
export class VoiceSttHttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly extra?: Record<string, unknown>,
    /** For the gateway's log. */
    readonly failure?: string,
  ) {
    super(message);
    this.name = 'VoiceSttHttpError';
  }
}

/**
 * Names a failure without its message: that can repeat a command, an address or a key, which
 * belong neither in an answer nor in a log.
 */
export function failureCode(cause: unknown): string {
  if (!(cause instanceof Error)) return 'unknown';
  const { code } = cause as { code?: unknown };
  if (typeof code === 'number' || (typeof code === 'string' && /^[A-Z_\d]+$/.test(code)))
    return `${cause.name} ${code}`;
  return cause.cause ? failureCode(cause.cause) : cause.name;
}
