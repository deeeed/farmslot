import { dropViewHash, extractDropKeyFromUrl, WORKBENCH_POSITION_VIEW } from '@farmslot/protocol';

import { hashParams, navigateHash } from '../../utils/url-state.js';
import {
  isPrimaryUnmodifiedClick,
  type WorkspaceNavigationEventLike,
} from '../app-shell/anchor-navigation.js';
import { dropsSelectionFromHash } from '../clipboard/clipboard-panel-url-state.js';

import { workspaceFields } from './native-workspace/workspace-effects.js';

/**
 * Asks the chat view to preview a drop a message links to. A view that previews it calls
 * `preventDefault()`; otherwise the link opens the Drops page.
 */
export interface ChatOpenDropDetail {
  /** Drop slug or id. */
  key: string;
  /** The drop on the Drops page (`#drops?drop=<key>`). */
  hash: string;
  /** Alt+click: in the pane the operator is not in. */
  otherPane?: boolean;
}

/**
 * The drop a message link names: a gateway or `farmslot://` drop address, or this page's own
 * `#drops?drop=` link, which the shell makes absolute before the click reaches the message.
 */
export function chatDropLink(
  href: string,
  gatewayUrl: string | null,
  pageUrl = location.href,
): ChatOpenDropDetail | undefined {
  const key = extractDropKeyFromUrl(href, gatewayUrl) ?? pageDropKey(href, pageUrl);
  return key ? { key, hash: dropViewHash(key) } : undefined;
}

function pageDropKey(href: string, pageUrl: string): string {
  return dropsSelectionFromHash(samePageHash(href, pageUrl));
}

/** The route of a link to this page (relative, or made absolute by the shell); else empty. */
export function samePageHash(href: string, pageUrl: string): string {
  if (!URL.canParse(href, pageUrl)) return '';
  const page = new URL(pageUrl);
  const url = new URL(href, page);
  const samePage =
    url.origin === page.origin && url.pathname === page.pathname && url.search === page.search;
  return samePage ? url.hash : '';
}

/**
 * Opens a clicked drop link and reports whether it did. Modified clicks keep the browser's own
 * new-tab and new-window behavior, as Alt does where no view has another pane for it.
 */
export function openChatDropLink(
  event: WorkspaceNavigationEventLike & Pick<Event, 'preventDefault'>,
  source: EventTarget,
  href: string,
  gatewayUrl: string | null,
): boolean {
  const otherPane = event.altKey;
  if (!isPrimaryUnmodifiedClick({ ...clickOf(event), altKey: false })) return false;
  const link = chatDropLink(href, gatewayUrl);
  if (!link) return false;
  const detail = otherPane ? { ...link, otherPane } : link;
  const previewed = !source.dispatchEvent(
    new CustomEvent<ChatOpenDropDetail>('chat-open-drop', {
      detail,
      bubbles: true,
      composed: true,
      cancelable: true,
    }),
  );
  // Unpreviewed, an in-page link still goes where it says, with its own search and filters.
  if (!previewed && (otherPane || !extractDropKeyFromUrl(href, gatewayUrl))) return false;
  event.preventDefault();
  if (!previewed) navigateHash(detail.hash);
  return true;
}

/** A mouse event has its fields on its prototype, so a spread of it has none. */
function clickOf({ type, button, metaKey, ctrlKey, shiftKey }: WorkspaceNavigationEventLike) {
  return { type, button, metaKey, ctrlKey, shiftKey };
}

export interface ChatDropPreviewHost {
  readonly session?: unknown;
  readonly compact: boolean;
  readonly workspaceAllowed: boolean;
  readonly hasFarmWorkspaceAccess: boolean;
  readonly updateComplete: Promise<boolean>;
  readonly renderRoot: {
    querySelector(
      selector: 'native-workspace',
    ): { openDrop(key: string, opensDrawer: boolean): Promise<void> } | null;
  };
  workspace: boolean;
  error: string;
}

/** Whether the chat has somewhere to preview a drop. */
export function canPreviewDrop(
  host: Pick<
    ChatDropPreviewHost,
    'session' | 'compact' | 'workspaceAllowed' | 'hasFarmWorkspaceAccess'
  >,
): boolean {
  return Boolean(
    host.session && !host.compact && host.workspaceAllowed && host.hasFarmWorkspaceAccess,
  );
}

/** Previews a linked drop beside the chat; a view with no room for it lets the link navigate. */
export function handleOpenDrop(
  host: ChatDropPreviewHost,
  event: CustomEvent<ChatOpenDropDetail>,
): void {
  if (!canPreviewDrop(host)) return;
  event.preventDefault();
  const opensDrawer = !host.workspace;
  host.error = '';
  host.workspace = true;
  void host.updateComplete.then(() =>
    host.renderRoot.querySelector('native-workspace')?.openDrop(event.detail.key, opensDrawer),
  );
}

/**
 * Opens the drawer for a drop the page address names: on load, and when Back or Forward returns
 * to it. The drawer then reads the drop itself.
 */
export function restoreDropDrawer(
  host: {
    readonly compact: boolean;
    readonly worker?: unknown;
    readonly selectedId: string;
    readonly initialSessionId: string;
    workspace: boolean;
  },
  params = hashParams(),
): void {
  const conversation = host.worker || host.selectedId || host.initialSessionId;
  if (conversation && !host.compact && params.has(workspaceFields.drop.key)) host.workspace = true;
}

/** A file or drop shown in one session does not follow the reader into another. */
export function leaveWorkspaceItemOnSessionChange(
  params: URLSearchParams,
  nextSessionId: string,
  nextNodeId: string,
): void {
  if (
    (params.get('sessionId') ?? '') === nextSessionId &&
    (params.get('executionNodeId') || 'local') === nextNodeId
  )
    return;
  for (const field of [
    workspaceFields.file,
    workspaceFields.line,
    workspaceFields.drop,
    WORKBENCH_POSITION_VIEW,
  ])
    params.delete(field.key);
}

declare global {
  interface HTMLElementEventMap {
    'chat-open-drop': CustomEvent<ChatOpenDropDetail>;
  }
}
