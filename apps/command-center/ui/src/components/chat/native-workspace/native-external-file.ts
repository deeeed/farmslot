import { css, html, LitElement, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type { NativeWorkspaceReadResult } from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';

import '../../diff-viewer/pierre-views.js';

import { gateway } from '../../../gateway-client.js';
import { colors, fonts } from '../../../styles/theme-tokens.js';
import { renderFileSkeleton } from '../../shared/loading-skeletons.js';
import { isTabularPath } from '../../shared/workspace-file-preview.js';
import {
  nativeExternalFileQuery,
  type NativeFilesTarget,
} from '../../workspace-files/workspace-files-target.js';
import { observeNativeResource } from '../native-session-observation.js';

import { loadCsvPreviewRenderer } from './workspace-csv-loader.js';
import {
  nativeWorkspaceMediaStyles,
  type WorkspaceHtmlView,
  type WorkspaceMediaBg,
  type WorkspaceMediaZoom,
} from './workspace-media.js';
import { WorkspaceMediaState } from './workspace-media-controller.js';
import type { WorkspaceCsvView } from './workspace-renderers.js';
import { renderSourceContent } from './workspace-source-content.js';

/** One file or folder outside a session's checkout, read-only, with the previews of Workspace. */
@customElement('native-external-file')
export class NativeExternalFile extends LitElement {
  @property({ attribute: false }) target?: NativeFilesTarget;
  @property() path = '';
  @property({ type: Number }) line = 0;
  @state() private read: ResourceQueryState<NativeWorkspaceReadResult> = { status: 'loading' };
  @state() private htmlView: WorkspaceHtmlView = 'preview';
  @state() private csvView: WorkspaceCsvView = 'table';
  @state() private bg: WorkspaceMediaBg = 'checker';
  @state() private zoom: WorkspaceMediaZoom = 'fit';
  private readonly media = new WorkspaceMediaState(this);
  private queryId = '';
  private stop?: () => void;

  static styles = [
    nativeWorkspaceMediaStyles,
    css`
      :host {
        display: block;
        min-width: 0;
        min-height: 0;
        overflow: auto;
        color: ${unsafeCSS(colors.textPrimary)};
        background: ${unsafeCSS(colors.bgSurface)};
        font: 12px/1.5 ${unsafeCSS(fonts.mono)};
      }
      .message {
        margin: 0;
        padding: 16px;
        color: ${unsafeCSS(colors.textMuted)};
      }
      .message[role='alert'] {
        color: ${unsafeCSS(colors.statusFail)};
      }
    `,
  ];

  override connectedCallback(): void {
    super.connectedCallback();
    // Lit keeps the properties, so an element that was only moved reads its file again.
    this.queryId = '';
    this.requestUpdate();
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.stop?.();
    this.stop = undefined;
    this.media.dispose();
  }

  private mediaTarget(target: NativeFilesTarget) {
    return { ...target, scopeKey: this.queryId };
  }

  protected override willUpdate(): void {
    const { target, path } = this;
    if (!target || !path || !this.isConnected) return;
    const query = nativeExternalFileQuery(target, path);
    if (query.id !== this.queryId) {
      this.queryId = query.id;
      this.stop?.();
      this.read = { status: 'loading' };
      this.stop = observeNativeResource(query, (state) => {
        if (this.queryId === query.id) this.read = state;
      });
    }
    this.media.sync(this.mediaTarget(target), this.read.data);
    if (this.csvView === 'table' && this.line === 0 && isTabularPath(path))
      loadCsvPreviewRenderer(() => this.requestUpdate());
  }

  private readonly openPath = (path: string) =>
    this.dispatchEvent(new CustomEvent('external-open-path', { detail: { path } }));

  private renderSource(target: NativeFilesTarget, source: NativeWorkspaceReadResult) {
    return renderSourceContent(
      {
        mediaState: this.media,
        mediaTarget: this.mediaTarget(target),
        line: this.line,
        markdownView: 'rendered',
        svgView: 'preview',
        htmlView: this.htmlView,
        csvView: this.csvView,
        mediaBg: this.bg,
        mediaZoom: this.zoom,
      },
      {
        onOpenExternalPath: this.openPath,
        onOpenPath: this.openPath,
        onSelectMediaBg: (bg) => (this.bg = bg),
        onSelectMediaZoom: (zoom) => (this.zoom = zoom),
        onSelectHtmlView: (view) => (this.htmlView = view),
        onSelectCsvView: (view) => (this.csvView = view),
        onRequestUpdate: () => this.requestUpdate(),
      },
      source,
    );
  }

  override render() {
    const { data, error } = this.read;
    if (this.target && data) return this.renderSource(this.target, data);
    if (gateway.connectionState !== 'connected')
      return html`<p class="message" role="alert">
        Not saved in this browser. Reconnect to read it.
      </p>`;
    return error
      ? html`<p class="message" role="alert">${error.message}</p>`
      : renderFileSkeleton('Loading file');
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'native-external-file': NativeExternalFile;
  }
  interface HTMLElementEventMap {
    /** An entry of a folder that is shown. */
    'external-open-path': CustomEvent<{ path: string }>;
  }
}
