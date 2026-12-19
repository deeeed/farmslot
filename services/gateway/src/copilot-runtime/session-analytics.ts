import type { NativeSessionClient } from '@farmslot/agent-runtime/native';
import type { NativeSessionInfo } from '@farmslot/protocol';

import {
  decorateNativeSession,
  noteSessionClosed,
  noteSessionState,
} from '../native-control/session-links.js';
import { noteNativeSessionAnalytics } from '../runs/analytics-session.js';

/** A confirmed Co-Pilot close: index the state and record the session's spend. */
export function noteCopilotSessionClosed(
  native: Pick<NativeSessionClient, 'inspect'>,
  owner: string,
  id: string,
): void {
  noteSessionClosed(owner, id);
  noteNativeSessionAnalytics(
    async () => decorateNativeSession(await native.inspect(owner, id)),
    'copilot',
  );
}

/** An observed Co-Pilot session state; a closed one also records its spend. */
export function noteCopilotSessionObserved(session: NativeSessionInfo): void {
  noteSessionState(session);
  if (session.state === 'closed')
    noteNativeSessionAnalytics(async () => decorateNativeSession(session), 'copilot');
}
