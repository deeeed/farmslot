import { Events, Methods } from '@farmslot/protocol';

/**
 * Which frames never enter a socket's shared deflate window.
 *
 * `ws-limits.ts` keeps one window per network socket. If a credential were in it, text an attacker
 * can place in a later frame (a chat message, a PR title, terminal output) would compress better when
 * it repeats part of that credential, and the frame's length on the wire would show it (CRIME/BREACH).
 * `compress: false` sends the frame as it is and leaves the window untouched.
 *
 * Audit of every `ws.send` in the gateway:
 * - `server.ts` `sendResponse`: the results below carry a credential. Refusals and every other result
 *   carry none: `auth.connect` returns a principal summary, `credential.list`, `auth.session.list`,
 *   `node.enrollment.list` and `llm.auth.list` return metadata, and `config.*` drops webhook secrets.
 *   Connection tickets (ADR-087) leave over HTTP only, never in a frame.
 * - `server.ts` `sendEvent`, `broadcast`, `deliverResourceChanges`: only the event below.
 * - `fleet/node-rpc.ts`: requests to a node carry process environments, file contents and commands, so
 *   none of them are compressed. `node-connect-helpers.ts` sends two constant requests.
 * - `runtime/screen-subscribers.ts`: H.264 frames, no credential. They skip deflate because they do
 *   not shrink, which also keeps them from pushing JSON out of the window.
 * What a signed-in reader opens (a file, a terminal) is content, not a credential of the connection.
 */
const SECRET_RESULTS: ReadonlySet<string> = new Set([
  Methods.AUTH_SESSION_EXCHANGE, // access and refresh token
  Methods.AUTH_SESSION_REFRESH, // access and refresh token
  Methods.AUTH_GITHUB_START, // one-use sign-in state, in the authorize URL
  Methods.AUTH_GITHUB_LINK_START, // the same, for linking
  Methods.PAIRING_CREATE, // pairing code
  Methods.PAIRING_CREATE_SELF, // pairing code
  Methods.PAIRING_EXCHANGE, // gateway credential
  Methods.CREDENTIAL_ISSUE, // credential secret, and the first administrator's
  Methods.NODE_ENROLLMENT_CREATE, // enrollment code
  Methods.NODE_ENROLLMENT_REDEEM, // node credential
]);
const SECRET_EVENTS: ReadonlySet<string> = new Set([
  Events.LLM_AUTH_LOGIN_PROGRESS, // provider sign-in URL with its one-use state
]);

/** `ws.send` options for a frame that carries a credential, or that is already compressed. */
export const UNCOMPRESSED = { compress: false } as const;

export function resultSendOptions(method: string): { compress?: boolean } {
  return SECRET_RESULTS.has(method) ? UNCOMPRESSED : {};
}

export function eventSendOptions(event: string): { compress?: boolean } {
  return SECRET_EVENTS.has(event) ? UNCOMPRESSED : {};
}
