import { css, html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  type DropArtifactGrant,
  type DropItem,
  dropKindBadge,
  dropLinkTarget,
  type DropListResult,
  dropViewHash,
  Methods,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { MAX_PREVIEW_BYTES, readVerifiedArtifactPreview } from '../../../artifact-response.js';
import { copyTextToClipboard } from '../../../utils/clipboard.js';
import { gatewayHttpOrigin } from '../../../utils/gateway-origin.js';
import { DropMarkdownLoader } from '../../clipboard/clipboard-markdown-loader.js';
import {
  dropArtifactKey,
  dropPreviewNotice,
  dropTitle,
  isBlockedDropFrameViolation,
  isFormattedMarkdownDrop,
  isImageArtifact,
  resolveDropShareViewerUrl,
} from '../../clipboard/clipboard-panel-model.js';
import { clipboardPanelStyles } from '../../clipboard/clipboard-panel-styles.js';
import { selectedDrop } from '../../clipboard/clipboard-panel-url-state.js';
import { DropAnnotationsController } from '../../clipboard/drop-annotations-controller.js';
import {
  dropAnnotationSubject,
  type DropNoteTarget,
} from '../../clipboard/drop-annotations-model.js';
import {
  renderMarkdownAnnotations,
  renderOverlayStage,
} from '../../clipboard/drop-annotations-renderers.js';
import { dropAnnotationsStyles } from '../../clipboard/drop-annotations-styles.js';
import { DropFrameLinks } from '../../clipboard/drop-frame-links.js';
import { DropToolsController } from '../../clipboard/drop-tools-controller.js';
import { renderDropActions, renderDropBody } from '../../clipboard/drop-tools-renderers.js';
import { loadDropArtifactGrant } from '../../shared/gateway-media-src.js';
import {
  markdownDocumentStyles,
  type MarkdownDocumentView,
  renderMarkdownDocument,
} from '../../shared/markdown-document-preview.js';
import { renderPreviewFullscreenButton } from '../../shared/preview-fullscreen-frame.js';
import { ResourceQueryController } from '../../shared/resource-query-controller.js';

import {
  renderWorkspaceExpandToggle,
  requestWorkspaceExpand,
  workspaceExpandToggleStyles,
} from './workspace-chrome-controls.js';

const COPIED_MS = 1500;
const dropsQuery = resourceQuery<DropListResult>(Methods.DROP_LIST, {});

export function dropPreviewTitle(drop: DropItem | undefined, key: string): string {
  return drop ? dropTitle(drop) : key;
}

/** What Copy copies and where Open goes: the viewer for a file, the address for a link. */
export function dropPreviewTargets(drop: DropItem, origin: string, grant?: DropArtifactGrant) {
  if (drop.artifact) {
    return {
      copyLabel: 'Copy link',
      copyText: resolveDropShareViewerUrl(origin, drop, grant?.viewerUrl),
      openLabel: 'Open in new tab',
      openUrl: grant?.viewerUrl,
    };
  }
  const link = drop.kind === 'link' ? dropLinkTarget(drop.text) : undefined;
  return {
    copyLabel: link ? 'Copy link' : 'Copy text',
    copyText: drop.text,
    openLabel: 'Open link',
    openUrl: link?.kind === 'web' ? link.url.toString() : undefined,
  };
}

/**
 * One drop beside Chat: the Drops page's preview, under the same sandbox, without its list.
 * Fires `drop-preview-close` when the reader closes it.
 */
@customElement('workspace-drop-preview')
export class WorkspaceDropPreview extends LitElement {
  static styles = [
    clipboardPanelStyles,
    markdownDocumentStyles,
    workspaceExpandToggleStyles,
    dropAnnotationsStyles,
    css`
      :host {
        min-width: 0;
      }
      .preview-title-wrap {
        min-width: 0;
      }
      .preview-title {
        overflow-wrap: anywhere;
      }
      /* Below the title row, so buttons that appear with the drop never move Close. */
      .actions {
        flex: 1 0 100%;
        flex-wrap: wrap;
      }
    `,
  ];

  /** Drop slug or id. */
  @property() dropKey = '';
  /** Set beside Chat, where the panel can take the full session width. */
  @property({ type: Boolean }) expandable = false;
  @property({ type: Boolean }) expanded = false;
  /** The chat beside the preview, where review notes go by default. */
  @property({ attribute: false }) sessionTarget?: DropNoteTarget;
  @state() private grant?: DropArtifactGrant;
  @state() private grantError = '';
  @state() private frameBlocked = false;
  @state() private copied = false;
  @state() private markdownView: MarkdownDocumentView = 'rendered';

  private readonly drops = new ResourceQueryController<DropListResult>(this);
  private readonly markdown = new DropMarkdownLoader(readVerifiedArtifactPreview, () =>
    this.requestUpdate(),
  );
  private readonly tools = new DropToolsController(this, readVerifiedArtifactPreview);
  private readonly notes = new DropAnnotationsController(this);
  private readonly frameLinks = new DropFrameLinks(this, () => {
    this.artifactKey = '';
    this.requestUpdate();
  });
  private artifactKey = '';
  private grantAbort?: AbortController;
  private copiedTimer?: ReturnType<typeof setTimeout>;

  private readonly onSecurityPolicyViolation = (event: SecurityPolicyViolationEvent): void => {
    if (
      isBlockedDropFrameViolation(
        event.effectiveDirective || event.violatedDirective,
        event.blockedURI,
        this.grant?.contentUrl,
        window.location.href,
      )
    )
      this.frameBlocked = true;
  };

  override connectedCallback(): void {
    super.connectedCallback();
    this.drops.setQuery(dropsQuery);
    document.addEventListener('securitypolicyviolation', this.onSecurityPolicyViolation);
  }

  override disconnectedCallback(): void {
    document.removeEventListener('securitypolicyviolation', this.onSecurityPolicyViolation);
    clearTimeout(this.copiedTimer);
    this.showArtifact(undefined);
    super.disconnectedCallback();
  }

  private get drop(): DropItem | undefined {
    return selectedDrop(this.drops.state.data?.drops ?? [], this.dropKey);
  }

  protected override willUpdate(): void {
    const drop = this.drop;
    this.showArtifact(drop);
    this.notes.defaultTarget = this.sessionTarget;
    this.notes.setSubject(
      dropAnnotationSubject(drop, {
        title: dropPreviewTitle(drop, this.dropKey),
        url: drop && dropPreviewTargets(drop, gatewayHttpOrigin(), this.grant).copyText,
        frameBlocked: this.frameBlocked,
        maxMarkdownBytes: MAX_PREVIEW_BYTES,
      }),
    );
    this.tools.sync({
      drop,
      contentUrl: this.grant?.contentUrl,
      markdown: this.markdown.text,
    });
  }

  /** Reads a drop file once per content version; a republished drop loads again. */
  private showArtifact(drop: DropItem | undefined): void {
    const key = dropArtifactKey(drop);
    if (key === this.artifactKey) return;
    this.artifactKey = key;
    this.grantAbort?.abort();
    this.grantAbort = undefined;
    this.grant = undefined;
    this.grantError = '';
    this.frameBlocked = false;
    this.markdown.reset();
    if (!drop?.artifact) return;
    const { sha256 } = drop.artifact;
    const abort = new AbortController();
    this.grantAbort = abort;
    void loadDropArtifactGrant(drop, abort.signal).then(
      (grant) => {
        if (abort.signal.aborted) return;
        this.grant = grant;
        if (isFormattedMarkdownDrop(drop, MAX_PREVIEW_BYTES))
          this.markdown.load({ key, url: grant.contentUrl, sha256 });
      },
      (error: unknown) => {
        if (!abort.signal.aborted)
          this.grantError = error instanceof Error ? error.message : String(error);
      },
    );
  }

  private async copy(text: string): Promise<void> {
    try {
      await copyTextToClipboard(text);
    } catch {
      // Neither clipboard path copied; the button keeps its label instead of claiming success.
      return;
    }
    this.copied = true;
    clearTimeout(this.copiedTimer);
    this.copiedTimer = setTimeout(() => (this.copied = false), COPIED_MS);
  }

  private renderMarkdown() {
    const { state } = this.markdown;
    if (state.status === 'error') {
      return html`<div class="error" role="alert">
        ${state.message}
        <button class="btn" @click=${() => this.markdown.retry()}>Retry</button>
      </div>`;
    }
    if (state.status !== 'ready') return html`<div class="empty">Loading markdown…</div>`;
    return renderMarkdownAnnotations(
      this.notes,
      renderMarkdownDocument({
        markdown: state.text,
        view: this.markdownView,
        onViewChange: (view) => (this.markdownView = view),
        testIdPrefix: 'workspace-drop',
      }),
    );
  }

  private renderBody(drop: DropItem, title: string) {
    if (!drop.artifact)
      return html`<div class="text-preview"><pre class="text-pre">${drop.text}</pre></div>`;
    if (this.grantError) return html`<div class="error" role="alert">${this.grantError}</div>`;
    if (!this.grant) return html`<div class="empty">Loading sandboxed artifact…</div>`;
    if (isImageArtifact(drop))
      return html`<div class="img-preview">
        ${renderOverlayStage(
          this.notes,
          html`<img src=${this.grant.contentUrl} alt=${title} />`,
          'image',
        )}
      </div>`;
    if (isFormattedMarkdownDrop(drop, MAX_PREVIEW_BYTES)) return this.renderMarkdown();
    if (this.frameBlocked) {
      return html`<div class="frame-blocked">
        This host's Content Security Policy blocked the inline preview. Open the drop in a new tab
        instead.
      </div>`;
    }
    return this.frameLinks.render(
      this.grant.contentUrl,
      title,
      (frame) => renderOverlayStage(this.notes, frame, 'frame'),
      'workspace-drop-frame',
    );
  }

  private renderActions(drop: DropItem | undefined) {
    const targets = drop && dropPreviewTargets(drop, gatewayHttpOrigin(), this.grant);
    return html`<div class="actions">
      <a
        class="btn primary"
        data-testid="workspace-drop-full-page"
        href=${dropViewHash(drop?.id ?? this.dropKey)}
        >Open full page</a
      >
      ${renderDropActions(this.tools, this.notes)}
      ${targets
        ? html`<button
            class="btn"
            data-testid="workspace-drop-copy"
            @click=${() => void this.copy(targets.copyText)}
          >
            ${this.copied ? 'Copied' : targets.copyLabel}
          </button>`
        : nothing}
      ${targets?.openUrl
        ? html`<a
            class="btn"
            data-testid="workspace-drop-external"
            href=${targets.openUrl}
            target="_blank"
            rel="noopener noreferrer"
            >${targets.openLabel}</a
          >`
        : nothing}
    </div>`;
  }

  override render() {
    const query = this.drops.state;
    const drop = this.drop;
    const notice = dropPreviewNotice(query, !drop);
    const title = dropPreviewTitle(drop, this.dropKey);
    return html`<div class="preview-bar">
        ${drop ? html`<span class="badge">${dropKindBadge(drop)}</span>` : nothing}
        <div class="preview-title-wrap">
          <div class="preview-title" data-testid="workspace-drop-title">${title}</div>
        </div>
        ${renderWorkspaceExpandToggle({
          expandable: this.expandable,
          expanded: this.expanded,
          onToggle: () => requestWorkspaceExpand(this, this.expanded),
          className: 'btn',
        })}
        ${renderPreviewFullscreenButton({ testId: 'workspace-drop-fullscreen', className: 'btn' })}
        <button
          class="btn"
          data-testid="workspace-drop-close"
          @click=${() => this.dispatchEvent(new CustomEvent('drop-preview-close'))}
        >
          Close
        </button>
        ${this.renderActions(drop)}
      </div>
      <preview-fullscreen-frame label=${title}
        >${drop
          ? renderDropBody(this.tools, this.notes, this.renderBody(drop, title))
          : html`<div class=${query.error ? 'error' : 'empty'} role="status">
              ${notice}
            </div>`}</preview-fullscreen-frame
      >`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'workspace-drop-preview': WorkspaceDropPreview;
  }
}
