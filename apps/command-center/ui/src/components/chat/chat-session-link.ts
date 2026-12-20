import {
  normalizeViewRoutePath,
  validViewRoute,
  viewRouteFromLink,
} from '@farmslot/protocol/surfaces/view-links';

import { navigateHash } from '../../utils/url-state.js';
import {
  isPrimaryUnmodifiedClick,
  type WorkspaceNavigationEventLike,
} from '../app-shell/anchor-navigation.js';

import { openChatDropLink, samePageHash } from './chat-drop-link.js';

/**
 * Asks the chat view to show a session a message links to beside the conversation. A view that
 * shows it calls `preventDefault()`; otherwise the link navigates to the session.
 */
export interface ChatOpenSessionDetail {
  sessionId: string;
  executionNodeId: string;
  /** The session on its own screen (`#native?sessionId=…`). */
  hash: string;
}

/** Below this width Chat and a side pane never sit side by side. */
const NARROW_VIEWPORT = '(max-width: 1000px)';

/**
 * The session a link names: a `farmslot://view/` link, this page's own `#native?sessionId=` (or
 * `#chat?sessionId=`) link, or that link made absolute by the shell before the click arrives.
 */
export function parseChatSessionLink(
  href: string,
  pageUrl = location.href,
): ChatOpenSessionDetail | undefined {
  const route = viewRouteFromLink(href) ?? samePageHash(href, pageUrl);
  if (!route || !validViewRoute(route)) return undefined;
  const [path = '', query = ''] = route.slice(1).split('?');
  if (normalizeViewRoutePath(path) !== 'native') return undefined;
  const params = new URLSearchParams(query);
  const sessionId = params.get('sessionId');
  if (!sessionId) return undefined;
  // The full screen selects a session only with its node named, so the hash always names it.
  const executionNodeId = params.get('executionNodeId') || 'local';
  params.set('executionNodeId', executionNodeId);
  return { sessionId, executionNodeId, hash: `#native?${params}` };
}

/**
 * Opens a clicked session link beside the chat, or on its own screen when no view takes it, and
 * reports whether it handled the click. Modified clicks keep the browser's own new-tab behavior.
 */
export function openChatSessionLink(
  event: WorkspaceNavigationEventLike & Pick<Event, 'preventDefault'>,
  source: EventTarget,
  href: string,
): boolean {
  if (!isPrimaryUnmodifiedClick(event)) return false;
  const detail = parseChatSessionLink(href);
  if (!detail) return false;
  const taken = !source.dispatchEvent(
    new CustomEvent<ChatOpenSessionDetail>('chat-open-session', {
      detail,
      bubbles: true,
      composed: true,
      cancelable: true,
    }),
  );
  event.preventDefault();
  // The full screen selects a session only with its node named, which the link may leave out.
  if (!taken) navigateHash(detail.hash);
  return true;
}

/** Opens a clicked drop or session link beside the chat; false leaves the click alone. */
export function openChatViewLink(
  event: WorkspaceNavigationEventLike & Pick<Event, 'preventDefault'>,
  source: EventTarget,
  href: string,
  gatewayUrl: string | null,
): boolean {
  return (
    openChatDropLink(event, source, href, gatewayUrl) || openChatSessionLink(event, source, href)
  );
}

export interface ChatSessionPeekHost {
  readonly session?: { readonly id: string; readonly executionNodeId: string };
  readonly compact: boolean;
  peekSession?: ChatOpenSessionDetail;
  workspaceExpanded: boolean;
}

/**
 * Shows a linked session beside a desktop conversation. A compact view (a peek itself, a sidekick)
 * or a narrow window lets the event bubble on, and the link navigates if nothing takes it.
 */
export function handleOpenSession(
  host: ChatSessionPeekHost,
  event: CustomEvent<ChatOpenSessionDetail>,
  narrow = typeof matchMedia === 'function' && matchMedia(NARROW_VIEWPORT).matches,
): void {
  if (!host.session || host.compact || narrow) return;
  event.preventDefault();
  // A link to the open conversation is already on screen.
  const { sessionId, executionNodeId } = event.detail;
  if (sessionId === host.session.id && executionNodeId === host.session.executionNodeId) return;
  host.workspaceExpanded = false;
  host.peekSession = event.detail;
}

export function closeSessionPeek(host: ChatSessionPeekHost): void {
  if (!host.peekSession) return;
  host.peekSession = undefined;
  host.workspaceExpanded = false;
}

/** Switching conversations or toggling Workspace puts the peeked session away. */
export function leaveSessionPeekOnChange(
  host: ChatSessionPeekHost,
  changed: ReadonlyMap<PropertyKey, unknown>,
): void {
  if (changed.has('selectedId') || changed.has('selectedNodeId') || changed.has('workspace'))
    closeSessionPeek(host);
}

/**
 * Whether `host` is the innermost session view an event came through. A file or drop link inside a
 * peeked session belongs to that session, never to the conversation it sits beside.
 */
export function isOwnSessionEvent(host: EventTarget, event: Event): boolean {
  const view = event
    .composedPath()
    .find((target) => 'localName' in target && target.localName === 'native-session-view');
  return !view || view === host;
}

declare global {
  interface HTMLElementEventMap {
    'chat-open-session': CustomEvent<ChatOpenSessionDetail>;
  }
}
