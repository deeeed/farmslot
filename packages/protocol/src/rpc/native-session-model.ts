import type { NativeSessionInfo, NativeSessionTargetParams } from './native-session.js';

/**
 * Changes the model or effort of a standalone session strictly between turns. Its runner stops, and
 * the saved conversation resumes on the new setting. An omitted field stays as it is; null returns
 * it to the runner's default.
 */
export interface NativeSessionSetModelParams extends NativeSessionTargetParams {
  model?: string | null;
  effort?: string | null;
}

export interface NativeSessionSetModelResult {
  session: NativeSessionInfo;
}

/** The states a session can change its model or account in: no turn is under way. */
export function isNativeSessionBetweenTurns(session: Pick<NativeSessionInfo, 'state'>): boolean {
  return session.state === 'idle' || session.state === 'closed' || session.state === 'failed';
}

/** Whether a client offers the model picker for this session. The host checks again. */
export function canSetNativeSessionModel(
  session: Pick<NativeSessionInfo, 'capabilities' | 'workerManaged' | 'customEnvironment'>,
): boolean {
  return !session.workerManaged && !session.customEnvironment && session.capabilities.resume;
}
