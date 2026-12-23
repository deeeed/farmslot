import { css, html, nothing, unsafeCSS } from 'lit';

import { WORKSPACE_INDEX_PATH_LIMIT } from '@farmslot/protocol';

import { colors, fonts } from '../../styles/theme-tokens.js';
import { waitAgeLabel } from '../decisions/needs-you-model.js';

import { type FileRow, highlightRuns } from './file-picker.js';
import type { WorkspaceFileIndex } from './workspace-file-index.js';

export const fileRowStyles = css`
  .rows {
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  .row {
    display: flex;
    align-items: baseline;
    gap: 8px;
    padding: 5px 12px;
    cursor: pointer;
    white-space: nowrap;
    border-left: 2px solid transparent;
  }
  .row:hover {
    background: ${unsafeCSS(colors.bgCard)};
  }
  .row[aria-selected='true'] {
    background: ${unsafeCSS(colors.bgCardHover)};
    border-left-color: ${unsafeCSS(colors.accent)};
  }
  .name {
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .folder {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    color: ${unsafeCSS(colors.textMuted)};
  }
  .note {
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  b {
    font-weight: 700;
    color: ${unsafeCSS(colors.accentHover)};
  }
  .status {
    padding: 6px 12px;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .status [role='alert'] {
    color: ${unsafeCSS(colors.statusFail)};
  }
`;

function highlighted(text: string, offset: number, positions: readonly number[]) {
  return highlightRuns(text, offset, positions).map((run) =>
    run.matched ? html`<b>${run.text}</b>` : run.text,
  );
}

/** Rows of a listbox whose input keeps the focus; `id` prefixes each option's id. */
export function renderFileRows(
  id: string,
  rows: readonly FileRow[],
  active: number,
  choose: (index: number, event: MouseEvent) => void,
) {
  return html`<div class="rows" role="listbox" id=${`${id}-rows`} aria-label="Files">
    ${rows.map(({ path, positions, note }, index) => {
      const name = path.lastIndexOf('/') + 1;
      return html`<div
        class="row"
        role="option"
        id=${`${id}-${index}`}
        data-path=${path}
        title=${path}
        aria-selected=${index === active ? 'true' : 'false'}
        @mousedown=${(event: MouseEvent) => event.preventDefault()}
        @click=${(event: MouseEvent) => choose(index, event)}
      >
        <span class="name">${highlighted(path.slice(name), name, positions)}</span>
        <span class="folder">${highlighted(path.slice(0, name), 0, positions)}</span>
        ${note ? html`<span class="note">${note}</span>` : nothing}
      </div>`;
    })}
  </div>`;
}

/** What the operator must know about the list: missing, saved, or cut. */
export function fileIndexNotice(
  index: WorkspaceFileIndex,
  connected: boolean,
  now = Date.now(),
): { text: string; error: boolean } | undefined {
  const { state } = index;
  const parts: string[] = [];
  if (!state.data) {
    if (!connected)
      return {
        text: 'Offline, and this browser has no saved file list for this workspace.',
        error: true,
      };
    return state.error
      ? { text: `Could not list files: ${state.error.message}`, error: true }
      : { text: 'Listing files…', error: false };
  }
  if (!connected)
    parts.push(`Offline: file list saved ${waitAgeLabel(state.observedAt ?? now, now)} ago`);
  else if (state.error)
    parts.push(
      `Could not refresh: ${state.error.message}. List from ${waitAgeLabel(state.observedAt ?? now, now)} ago`,
    );
  if (state.data.truncated)
    parts.push(
      `List cut at ${WORKSPACE_INDEX_PATH_LIMIT.toLocaleString('en-US')} files; some are missing`,
    );
  return parts.length ? { text: parts.join(' · '), error: false } : undefined;
}

export function stepRow(active: number, count: number, direction: -1 | 1): number {
  return count ? (active + direction + count) % count : 0;
}
