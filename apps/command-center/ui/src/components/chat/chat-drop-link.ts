import { dropViewHash, extractDropKeyFromUrl } from '@farmslot/protocol';

import { navigateHash } from '../../utils/url-state.js';
import {
  isPrimaryUnmodifiedClick,
  type WorkspaceNavigationEventLike,
} from '../app-shell/anchor-navigation.js';
import { dropsSelectionFromHash } from '../clipboard/clipboard-panel-url-state.js';

/**
 * Asks the chat view to preview a drop a message links to. A view that previews it calls
 * `preventDefault()`; otherwise the link opens the Drops page.
 */
export interface ChatOpenDropDetail {
  /** Drop slug or id. */
  key: string;
  /** The drop on the Drops page (`#drops?drop=<key>`). */
  hash: string;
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
  if (!URL.canParse(href, pageUrl)) return '';
  const page = new URL(pageUrl);
  const url = new URL(href, page);
  const samePage =
    url.origin === page.origin && url.pathname === page.pathname && url.search === page.search;
  return samePage ? dropsSelectionFromHash(url.hash) : '';
}

/**
 * Opens a clicked drop link and reports whether it did. Modified clicks keep the browser's own
 * new-tab and new-window behavior.
 */
export function openChatDropLink(
  event: WorkspaceNavigationEventLike & Pick<Event, 'preventDefault'>,
  source: EventTarget,
  href: string,
  gatewayUrl: string | null,
): boolean {
  if (!isPrimaryUnmodifiedClick(event)) return false;
  const detail = chatDropLink(href, gatewayUrl);
  if (!detail) return false;
  event.preventDefault();
  const previewed = !source.dispatchEvent(
    new CustomEvent<ChatOpenDropDetail>('chat-open-drop', {
      detail,
      bubbles: true,
      composed: true,
      cancelable: true,
    }),
  );
  if (!previewed) navigateHash(detail.hash);
  return true;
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

/** Previews a linked drop beside the chat; a view with no room for it lets the link navigate. */
export function handleOpenDrop(
  host: ChatDropPreviewHost,
  event: CustomEvent<ChatOpenDropDetail>,
): void {
  if (!host.session || host.compact || !host.workspaceAllowed || !host.hasFarmWorkspaceAccess)
    return;
  event.preventDefault();
  const opensDrawer = !host.workspace;
  host.error = '';
  host.workspace = true;
  void host.updateComplete.then(() =>
    host.renderRoot.querySelector('native-workspace')?.openDrop(event.detail.key, opensDrawer),
  );
}

declare global {
  interface HTMLElementEventMap {
    'chat-open-drop': CustomEvent<ChatOpenDropDetail>;
  }
}
