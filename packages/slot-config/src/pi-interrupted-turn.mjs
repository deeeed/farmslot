/** Providers on the farm's own hardware: their turns have no price. */
export const LOCAL_PI_PROVIDERS = ['ollama', 'sparks', 'localsparks', 'lmstudio'];

/** Why a session of nothing but `partial` turns has no cost. */
export const UNMETERED_TURNS_ONLY = 'Every turn was interrupted before its usage was reported';

/**
 * How a hosted turn that failed or was aborted ended, when it reported no usage. `empty` ended
 * before any content (an HTTP error such as a 520, a clean worker stop) and billed nothing.
 * `partial` had started streaming, so it may have been billed an amount Pi never learned.
 */
export function piInterruptedTurn(message, provider) {
  // Local providers stay unpriced, so an interrupted turn is never their cost.
  if (provider && LOCAL_PI_PROVIDERS.includes(provider)) return null;
  if (message.stopReason !== 'error' && message.stopReason !== 'aborted') return null;
  if (!Array.isArray(message.content)) return null;
  return message.content.length === 0 ? 'empty' : 'partial';
}
