import {
  normalizeViewRoutePath,
  validViewRoute,
  viewRouteFromLink,
} from '@farmslot/protocol/surfaces/view-links';

import {
  isPrimaryUnmodifiedClick,
  type WorkspaceNavigationEventLike,
} from '../app-shell/anchor-navigation.js';

import { openChatDropLink } from './chat-drop-link.js';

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
  const hash = viewRouteFromLink(href) ?? pageHash(href, pageUrl);
  if (!hash || !validViewRoute(hash)) return undefined;
  const [path = '', query = ''] = hash.slice(1).split('?');
  if (normalizeViewRoutePath(path) !== 'native') return undefined;
  const params = new URLSearchParams(query);
  const sessionId = params.get('sessionId');
  if (!sessionId) return undefined;
  return { sessionId, executionNodeId: params.get('executionNodeId') || 'local', hash };
}

function pageHash(href: string, pageUrl: string): string {
  if (!URL.canParse(href, pageUrl)) return '';
  const page = new URL(pageUrl);
  const url = new URL(href, page);
  const samePage =
    url.origin === page.origin && url.pathname === page.pathname && url.search === page.search;
  return samePage ? url.hash : '';
}

/**
 * Opens a clicked session link beside the chat and reports whether it did. Modified clicks keep
 * the browser's own new-tab behavior; a link no view takes navigates as written.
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
  if (taken) event.preventDefault();
  return taken;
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
  readonly session?: { readonly id: string };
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
  if (event.detail.sessionId === host.session.id) return;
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
  if (!host.peekSession) return;
  if (changed.has('selectedId') || changed.has('selectedNodeId') || changed.has('workspace'))
    host.peekSession = undefined;
}

declare global {
  interface HTMLElementEventMap {
    'chat-open-session': CustomEvent<ChatOpenSessionDetail>;
  }
}
