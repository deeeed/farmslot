import { CONTEXT_TOO_LARGE_ERROR_CODE } from '@farmslot/protocol';

/** An authoritative native runner failure, not missing observability. */
export class RunnerExecutionError extends Error {
  override name = 'RunnerExecutionError';

  /** @param observedAt When the runner recorded this failure, if a record says so. */
  constructor(
    message: string,
    readonly observedAt?: number,
  ) {
    super(message);
  }
}

/**
 * Authoritative HTTP 413 / payload-too-large failure on a worker session.
 * Further turns or nudges in the same session will keep failing, so monitoring
 * blocks immediately with reason `context-too-large` instead of nudging.
 */
export class RunnerContextTooLargeError extends RunnerExecutionError {
  override name = 'RunnerContextTooLargeError';
  readonly code = CONTEXT_TOO_LARGE_ERROR_CODE;
}
