// Dispatch failures that no later attempt of the same queue row can pass.
import { GatewayMethodError } from '../core/method-error.js';
import { EVAL_TRIAL_START_VALIDATION_PREFIX } from '../evals/trial-validation.js';

export function isNonRetryableEvalQueueError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return (
    message.startsWith(EVAL_TRIAL_START_VALIDATION_PREFIX) ||
    message.startsWith('Invalid candidate axes:') ||
    message.startsWith('Experiment manifest project mismatch:') ||
    message.startsWith('Existing trial has no package path:')
  );
}

/** Authorization / native-owner errors are permanent policy rejections, never transient slot waits. */
export function isNonRetryableAuthDispatchError(err: unknown): boolean {
  if (err instanceof GatewayMethodError && err.code === 'AUTH_FORBIDDEN') return true;
  if (err instanceof Error) {
    if ('code' in err && err.code === 'AUTH_FORBIDDEN') return true;
    if (err.message.includes('Native execution requires this principal to own')) return true;
  }
  return false;
}
