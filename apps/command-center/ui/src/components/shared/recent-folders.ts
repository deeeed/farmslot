// The recent-folders list of a launch form: folder name first, then where it is.
import { css, html, nothing, unsafeCSS } from 'lit';

import type { RecentLaunchFolder } from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';

export function folderName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1) || path;
}

export const recentFolderStyles = css`
  .recent-folders {
    display: grid;
    gap: 2px;
    max-height: 264px;
    overflow-y: auto;
  }
  .recent-folder {
    display: flex;
    align-items: baseline;
    gap: 10px;
    min-width: 0;
    padding: 7px 10px;
    border: 1px solid transparent;
    border-radius: 5px;
    background: transparent;
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: 11px;
    text-align: left;
  }
  .recent-folder:hover:not(:disabled) {
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  .recent-folder[aria-pressed='true'] {
    border-color: ${unsafeCSS(colors.accent)};
    background: color-mix(in srgb, ${unsafeCSS(colors.accent)} 22%, transparent);
  }
  .recent-folder-name {
    flex: none;
    max-width: 60%;
    overflow: hidden;
    color: ${unsafeCSS(colors.textPrimary)};
    font-size: 12px;
    font-weight: 700;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .recent-folder-path {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .recent-folder-node {
    flex: none;
    color: ${unsafeCSS(colors.textMuted)};
  }
`;

export function renderRecentFolders(input: {
  folders: readonly RecentLaunchFolder[];
  /** Machine being launched on; folders last used elsewhere name theirs. */
  nodeId: string;
  selected: string;
  disabled: boolean;
  testId: string;
  onPick: (path: string) => void;
}) {
  if (input.folders.length === 0) return nothing;
  return html`<div
    class="recent-folders"
    role="group"
    aria-label="Recent folders"
    data-testid=${input.testId}
  >
    ${input.folders.map(
      ({ nodeId, path }) =>
        html`<button
          type="button"
          class="recent-folder"
          data-folder-path=${path}
          title=${path}
          aria-pressed=${String(path === input.selected)}
          ?disabled=${input.disabled}
          @click=${() => input.onPick(path)}
        >
          <span class="recent-folder-name">${folderName(path)}</span>
          <span class="recent-folder-path">${path}</span>
          ${nodeId === input.nodeId
            ? nothing
            : html`<span class="recent-folder-node">${nodeId}</span>`}
        </button>`,
    )}
  </div>`;
}
