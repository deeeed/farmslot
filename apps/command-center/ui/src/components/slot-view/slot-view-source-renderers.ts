import { html, nothing } from 'lit';

import { gateway } from '../../gateway-client.js';
import { colors, fonts } from '../../styles/theme-tokens.js';
import { buildEditorUrl, getEditorOption, openEditorUrl } from '../../utils/editor-links.js';
import { gatewayMediaSrc } from '../shared/gateway-media-src.js';
import { renderFileSkeleton } from '../shared/loading-skeletons.js';
import { renderMediaFallbackPane } from '../shared/media-preview-pane.js';
import {
  classifyWorkspaceFile,
  dispatchWorkspaceFilePreview,
  isNonTextWorkspaceFile,
} from '../shared/workspace-file-preview.js';
import { fileIndexNotice } from '../workspace-files/file-row-renderers.js';

import type { SlotView } from './slot-view.js';
import { editSlotViewFile, slotViewEditable } from './slot-view-edit-effects.js';
import { renderSlotViewSaveControl } from './slot-view-edit-renderers.js';
import {
  openSlotViewIndexedFile,
  slotViewRevealLine,
} from './slot-view-file-navigation-effects.js';
import {
  renderSlotInlineMedia,
  setSlotViewMedia,
  slotGatewayFileUrl,
  slotViewMedia,
} from './slot-view-media-renderer.js';
import { basename, extToLanguage, type OpenFile, realPath } from './slot-view-model.js';
import { slotViewTabRead } from './slot-view-tab-content.js';

export function renderSearchPanel(view: SlotView) {
  return html`
    <div class="sv-search-panel">
      <div class="sv-search-mode-toggle">
        <button
          class="sv-search-mode-btn ${view._searchMode === 'files' ? 'active' : ''}"
          @click=${() => {
            view._searchMode = 'files';
          }}
        >
          Files
        </button>
        <button
          class="sv-search-mode-btn ${view._searchMode === 'content' ? 'active' : ''}"
          @click=${() => {
            view._searchMode = 'content';
          }}
        >
          Content
        </button>
      </div>
      <input
        class="sv-search-input"
        type="text"
        placeholder="${view._searchMode === 'files'
          ? 'Search file names...'
          : 'Search in files...'}"
        .value=${view._searchQuery}
        @input=${(e: InputEvent) => {
          view._searchQuery = (e.target as HTMLInputElement).value;
        }}
        @keydown=${(e: KeyboardEvent) => {
          if (e.key === 'Enter' && view._searchMode === 'content') view._executeSearch();
        }}
      />
      ${view._searchMode === 'files'
        ? view._renderFileSearchResults()
        : view._renderContentSearchResults()}
    </div>
  `;
}

export function renderFileSearchResults(view: SlotView) {
  const files = view._workspaceFiles;
  const notice = fileIndexNotice(files.index, gateway.connectionState === 'connected');
  const noticeRow = notice
    ? html`<div class="sv-search-status" role=${notice.error ? 'alert' : 'status'}>
        ${notice.text}
      </div>`
    : nothing;
  if (!view._searchQuery.trim()) {
    const count = files.index.paths.length;
    return html`${noticeRow}${count
      ? html`<div class="sv-search-status">${count} files indexed</div>`
      : nothing}`;
  }
  const { rows, total, line, column } = files.listRows(view._searchQuery);
  if (!rows.length) {
    return html`${noticeRow}
      <div class="sv-search-status">No files found</div>`;
  }
  return html`
    ${noticeRow}
    <div class="sv-search-results">
      ${rows.map(
        ({ path }) => html`
          <div
            class="sv-search-match"
            @click=${(event: MouseEvent) =>
              void openSlotViewIndexedFile(view, path, line, column, event.altKey)}
          >
            <span class="sv-file-result-name">${basename(path)}</span>
            <span class="sv-file-result-dir"
              >${path.substring(0, path.length - basename(path).length)}</span
            >
          </div>
        `,
      )}
      ${total > rows.length
        ? html` <div class="sv-search-status">${total - rows.length} more...</div> `
        : ''}
    </div>
  `;
}

export function renderContentSearchResults(view: SlotView) {
  const groups = new Map<string, Array<{ line: number; column: number; text: string }>>();
  for (const m of view._searchResults) {
    if (!groups.has(m.file)) groups.set(m.file, []);
    groups.get(m.file)!.push({ line: m.line, column: m.column, text: m.text });
  }

  return html`
    ${view._searchLoading ? html`<div class="sv-search-status">Searching...</div>` : ''}
    ${!view._searchLoading && view._searchResults.length === 0 && view._searchQuery
      ? html` <div class="sv-search-status">No results (press Enter to search)</div> `
      : ''}
    <div class="sv-search-results">
      ${[...groups.entries()].map(
        ([file, matches]) => html`
          <div class="sv-search-file-group">
            <div class="sv-search-file-header">${file}</div>
            ${matches.map(
              (m) => html`
                <div
                  class="sv-search-match"
                  @click=${(event: MouseEvent) =>
                    view._openSearchResult(file, m.line, event.altKey)}
                >
                  <span class="sv-search-line-num">${m.line}</span>
                  <span class="sv-search-line-text">${m.text}</span>
                </div>
              `,
            )}
          </div>
        `,
      )}
    </div>
    ${view._searchTruncated
      ? html`<div class="sv-search-status">Results truncated (max 200)</div>`
      : ''}
  `;
}

export function renderSourcePanel(view: SlotView) {
  const hasPinned = !!view._pinnedFolder;
  const pinnedOpen = hasPinned && view._sections.pinned !== false;
  const sourceOpen = view._sections.source;

  return html`
    ${hasPinned
      ? html`
          <div class="sv-section-header" @click=${() => view._toggleSection('pinned')}>
            <span class="sv-section-arrow">${pinnedOpen ? '\u25BE' : '\u25B8'}</span>
            <span class="sv-section-title">${view._pinnedFolder}</span>
            <button
              class="sv-unpin-btn"
              title="Unpin folder"
              @click=${(e: Event) => {
                e.stopPropagation();
                view._unpinFolder();
              }}
            >
              ×
            </button>
          </div>
          ${pinnedOpen
            ? html`
                <div class="sv-section-body sv-pinned-body" style="height:${view._pinnedHeight}px">
                  <file-tree
                    .actionsDisabled=${view._isLive && !view._workspaceReads.ready}
                    .entries=${view._pinnedEntries}
                    .gitStatus=${view._gitStatusMap}
                    .selectedPath=${realPath(view._activeFile)}
                    @file-select=${(e: CustomEvent) =>
                      view._handleFileSelect(e.detail.path, e.detail.otherPane)}
                    @file-pin=${(e: CustomEvent) => {
                      view._handleFileSelect(e.detail.path);
                      view._pinFile(e.detail.path);
                    }}
                    @dir-expand=${(e: CustomEvent) => view._handlePinnedDirExpand(e.detail.path)}
                    @tree-action=${(e: CustomEvent) => view._handleTreeAction(e.detail)}
                  ></file-tree>
                </div>
                <div
                  class="sv-resize-v ${view._resizing ? 'active' : ''}"
                  @mousedown=${(e: MouseEvent) => view._onResizeStart(e)}
                ></div>
              `
            : nothing}
        `
      : ''}

    <div class="sv-section-header" @click=${() => view._toggleSection('source')}>
      <span class="sv-section-arrow">${sourceOpen ? '\u25BE' : '\u25B8'}</span>
      <span class="sv-section-title">Source Control</span>
      ${(() => {
        const uncommitted = view._git?.changes.length ?? 0;
        const committed = view._branchDiffFiles.length;
        const total = uncommitted + committed;
        return total > 0 ? html` <span class="sv-section-badge">${total}</span> ` : '';
      })()}
    </div>
    ${sourceOpen
      ? html` <div class="sv-section-body sv-source-body">${view._renderSidebarSource()}</div> `
      : nothing}
  `;
}

/** A file tab as the editor shows it. */
type EditorTab = Pick<OpenFile, 'path' | 'type'>;

/** Opens the file itself where the operator edits: the header of the slot opens its checkout. */
function renderOpenInEditor(view: SlotView, path: string, line: number) {
  if (!view._repoPath || !view._slot) return nothing;
  const url = buildEditorUrl({
    editor: view._editor,
    cwd: view._repoPath,
    relativePath: path,
    line,
    host: view._isLocal ? '' : view._slot.machine,
  });
  const { label } = getEditorOption(view._editor);
  return html`<button
    type="button"
    class="sv-mode-toggle"
    data-testid="slot-file-open-editor"
    title="Open this file in ${label}"
    @click=${() => openEditorUrl(url)}
  >
    Open in ${label}
  </button>`;
}

export function renderEditorHeader(view: SlotView, tab: EditorTab) {
  const filePath = realPath(tab.path);
  const isBranchDiff = tab.path.startsWith('branch:');
  const nonText = isNonTextWorkspaceFile(filePath);
  const previewKind = classifyWorkspaceFile(filePath);
  const hasChanges = view._isChangedFile(filePath) || isBranchDiff;
  const { previewMode } = slotViewMedia(view, tab.path);
  const revealing = slotViewRevealLine(view, tab.path) > 0;
  const fileCommentCount = view._getCommentThreadsForFile(filePath).length;
  return html`
    <div class="sv-editor-header">
      <span class="sv-editor-filepath"
        >${filePath}${isBranchDiff
          ? html` <span style="color:${colors.textMuted}; font-size:${fonts.sizeXs}"
              >(vs ${view._branchDiffBase})</span
            >`
          : ''}</span
      >
      <div class="sv-editor-header-actions">
        ${tab.type === 'file' && previewKind === 'svg' && !revealing
          ? html`
              <button
                type="button"
                class="sv-mode-toggle ${previewMode !== 'source' ? 'active' : ''}"
                data-testid="slot-svg-preview"
                @click=${() => setSlotViewMedia(view, tab.path, { previewMode: 'preview' })}
              >
                Preview
              </button>
              <button
                type="button"
                class="sv-mode-toggle ${previewMode === 'source' ? 'active' : ''}"
                data-testid="slot-svg-source"
                @click=${() => setSlotViewMedia(view, tab.path, { previewMode: 'source' })}
              >
                Source
              </button>
            `
          : ''}
        ${view._prNumber && tab.type === 'file' && !nonText
          ? html`
              <button
                class="sv-mode-toggle ${view._showInlineComments ? 'active' : ''}"
                @click=${() => {
                  view._showInlineComments = !view._showInlineComments;
                }}
                title="Toggle inline review comments"
              >
                ${fileCommentCount > 0 ? `Comments (${fileCommentCount})` : 'Comments'}
              </button>
            `
          : ''}
        ${hasChanges && !nonText
          ? html`
              <button
                class="sv-mode-toggle ${tab.type === 'file' ? '' : 'active'}"
                @click=${() => view._toggleEditorMode(tab.path)}
                title="Toggle between code and diff view"
              >
                ${tab.type === 'diff' ? 'Code' : 'Diff'}
              </button>
            `
          : ''}
        ${tab.type === 'file' && !isBranchDiff && !nonText
          ? renderSlotViewSaveControl(view, tab.path)
          : ''}
        ${renderOpenInEditor(view, filePath, slotViewRevealLine(view, tab.path))}
      </div>
    </div>
  `;
}

function renderSlotCodeViewer(
  view: SlotView,
  path: string,
  filePath: string,
  isBranchDiff: boolean,
) {
  // A current draft's edited text is what the user is editing, over the file as last read.
  const content = view._fileDrafts.get(path)?.editedContent ?? view._files.get(path) ?? '';
  const lang = extToLanguage(filePath);
  const commentThreads = view._getCommentThreadsForFile(filePath);
  const editing = !isBranchDiff && slotViewEditable(view, path);
  const revealLine = slotViewRevealLine(view, path);
  return html`<code-viewer
    .content=${content || ''}
    .readOnly=${!editing}
    .contentRevision=${view._editorRevision}
    @content-change=${(e: CustomEvent<{ content: string }>) =>
      void editSlotViewFile(view, path, e.detail.content)}
    .language=${lang}
    .filename=${basename(filePath)}
    .filePath=${filePath}
    .commentThreads=${commentThreads}
    .showComments=${view._showInlineComments}
    .revealLine=${revealLine}
    .revealColumn=${revealLine ? view._revealColumn : 0}
    .diagnostics=${view._diagnostics}
    @glyph-click=${(e: CustomEvent) => view._handleGlyphClick(path, e.detail.line)}
    @open-file=${(e: CustomEvent) => view._handleOpenFile(e.detail.path, e.detail.line)}
  ></code-viewer>`;
}

/** Why a tab has nothing to show yet, such as one restored before its content was read. */
function renderUnread(view: SlotView, tab: EditorTab) {
  const { error } = slotViewTabRead(view, tab);
  if (!error && gateway.connectionState === 'connected')
    return renderFileSkeleton(`Loading ${basename(realPath(tab.path))}`);
  return html`<div class="sv-empty-editor" role=${error ? 'alert' : 'status'}>
    ${error || NOT_SAVED}
  </div>`;
}

const NOT_SAVED = 'Not saved in this browser. Reconnect to read it.';

export function renderEditor(view: SlotView, tab: EditorTab) {
  const filePath = realPath(tab.path);
  const isBranchDiff = tab.path.startsWith('branch:');

  if (tab.type === 'diff') {
    const diff = view._diffs.get(tab.path);
    if (diff === undefined) return renderUnread(view, tab);
    if (!diff) return html`<div class="sv-empty-editor">No diff available</div>`;
    return html`<div class="sv-diff-pane">
      ${view._testFilter.renderFileDiff(
        filePath,
        () => html`<diff-review .diff=${diff} .filename=${basename(filePath)}></diff-review>`,
      )}
    </div>`;
  }

  const unread =
    view._isLive &&
    !isNonTextWorkspaceFile(filePath) &&
    !view._files.has(tab.path) &&
    !view._fileDrafts.has(tab.path);
  if (unread) return renderUnread(view, tab);
  const renderCode = () => renderSlotCodeViewer(view, tab.path, filePath, isBranchDiff);
  return dispatchWorkspaceFilePreview(
    { path: filePath },
    {
      line: slotViewRevealLine(view, tab.path),
      svgView: slotViewMedia(view, tab.path).previewMode,
    },
    {
      media: (kind) => renderSlotInlineMedia(view, tab.path, kind, renderCode),
      markdown: renderCode,
      code: renderCode,
      binary: () =>
        isBranchDiff
          ? renderMediaFallbackPane({
              path: filePath,
              message: 'Binary file — inline preview is not available for branch snapshots.',
            })
          : renderMediaFallbackPane({
              path: filePath,
              downloadHref: gatewayMediaSrc(slotGatewayFileUrl(view, tab.path)),
            }),
    },
  );
}
