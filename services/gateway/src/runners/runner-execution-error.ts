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

/** A native worker's last turn failed and its account's own quota reading has nothing left. */
export class RunnerQuotaExhaustedError extends RunnerExecutionError {
  override name = 'RunnerQuotaExhaustedError';

  constructor(
    message: string,
    observedAt: number,
    /** The failed command, or the pending recovery's command when a switch was cut short. */
    readonly commandId: string,
    /** A switch was already recorded and has to be finished rather than chosen again. */
    readonly switchPending: boolean,
  ) {
    super(message, observedAt);
  }
}
