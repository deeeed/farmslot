import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type { FsReadResult, NativeWorkspaceReadResult } from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';

import '../diff-viewer/code-viewer.js';

import { gateway } from '../../gateway-client.js';
import { colors, fonts } from '../../styles/theme-tokens.js';
import { observeNativeResource } from '../chat/native-session-observation.js';
import { isNonTextWorkspaceFile } from '../shared/workspace-file-preview.js';
import { basename, extToLanguage } from '../slot-view/slot-view-model.js';

import type { OpenedFile } from './workspace-files.js';
import { workspaceFileQuery, type WorkspaceFilesTarget } from './workspace-files-target.js';

type FileState = ResourceQueryState<FsReadResult | NativeWorkspaceReadResult>;

/** The other pane: one file, read-only, beside the screen's own viewer. */
@customElement('workspace-file-pane')
export class WorkspaceFilePane extends LitElement {
  @property({ attribute: false }) target?: WorkspaceFilesTarget;
  @property({ attribute: false }) file?: OpenedFile;
  @state() private read: FileState = { status: 'loading' };
  private queryId = '';
  private stop?: () => void;

  static styles = css`
    :host {
      display: flex;
      flex-direction: column;
      min-width: 0;
      min-height: 0;
      overflow: hidden;
      border-left: 1px solid ${unsafeCSS(colors.bgCardHover)};
      background: ${unsafeCSS(colors.bgSurface)};
      font: 12px/1.5 ${unsafeCSS(fonts.mono)};
    }
    header {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 4px 8px;
      color: ${unsafeCSS(colors.textSecondary)};
      border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
    }
    .path {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    button {
      padding: 0 6px;
      color: ${unsafeCSS(colors.textMuted)};
      background: transparent;
      border: 0;
      border-radius: 4px;
      font: inherit;
      cursor: pointer;
    }
    button:hover {
      color: ${unsafeCSS(colors.textPrimary)};
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    button:focus-visible {
      outline: 1px solid ${unsafeCSS(colors.accent)};
    }
    .body {
      flex: 1;
      min-height: 0;
      overflow: auto;
    }
    .message {
      margin: 0;
      padding: 16px;
      color: ${unsafeCSS(colors.textMuted)};
    }
    .message[role='alert'] {
      color: ${unsafeCSS(colors.statusFail)};
    }
  `;

  override connectedCallback(): void {
    super.connectedCallback();
    // Lit keeps the properties, so a pane that was only moved reads its file again.
    this.queryId = '';
    this.requestUpdate();
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.stop?.();
    this.stop = undefined;
  }

  protected override willUpdate(): void {
    const path = this.file?.path;
    if (!this.target || !path || !this.isConnected) return;
    const query = workspaceFileQuery(this.target, path);
    if (query.id === this.queryId) return;
    this.queryId = query.id;
    this.stop?.();
    this.read = { status: 'loading' };
    if (!isNonTextWorkspaceFile(path))
      this.stop = observeNativeResource(query, (state) => {
        if (this.queryId === query.id) this.read = state;
      });
  }

  private renderBody(file: OpenedFile) {
    if (isNonTextWorkspaceFile(file.path))
      return html`<p class="message">This pane shows text files. Open it in the main pane.</p>`;
    const { data, error } = this.read;
    if (data?.content !== undefined)
      return html`<code-viewer
        .content=${data.content}
        .readOnly=${true}
        .language=${extToLanguage(file.path)}
        .filename=${basename(file.path)}
        .filePath=${file.path}
        .revealLine=${file.line}
        .revealColumn=${file.column}
      ></code-viewer>`;
    if (gateway.connectionState !== 'connected')
      return html`<p class="message" role="alert">
        Not saved in this browser. Reconnect to read it.
      </p>`;
    return error
      ? html`<p class="message" role="alert">${error.message}</p>`
      : html`<p class="message" role="status">Loading…</p>`;
  }

  override render() {
    const { file } = this;
    if (!file) return nothing;
    return html`<header>
        <span class="path" title=${file.path}>${file.path}</span>
        <span>read-only</span>
        <button
          type="button"
          aria-label="Close ${file.path}"
          @click=${() => this.dispatchEvent(new CustomEvent('pane-close'))}
        >
          ×
        </button>
      </header>
      <div class="body" tabindex="-1">${this.renderBody(file)}</div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'workspace-file-pane': WorkspaceFilePane;
  }
}
