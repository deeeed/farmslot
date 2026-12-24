import { html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  type DropArtifactGrant,
  type DropItem,
  dropKindBadge,
  dropLinkTarget,
  type DropListResult,
  Methods,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { MAX_PREVIEW_BYTES, readVerifiedArtifactPreview } from '../../artifact-response.js';
import { copyTextToClipboard } from '../../utils/clipboard.js';
import { gatewayHttpOrigin } from '../../utils/gateway-origin.js';
import { pageBackAction } from '../../utils/page-back.js';
import { loadDropArtifactGrant } from '../shared/gateway-media-src.js';
import {
  markdownDocumentStyles,
  type MarkdownDocumentView,
  renderMarkdownDocument,
} from '../shared/markdown-document-preview.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import { DropMarkdownLoader } from './clipboard-markdown-loader.js';
import {
  DROP_KIND_FILTERS,
  dropArtifactKey,
  type DropKindFilter,
  dropPreviewNotice,
  dropsViewState,
  dropTitle,
  formatDropBytes,
  isBlockedDropFrameViolation,
  isFormattedMarkdownDrop,
  isImageArtifact,
  isMarkdownArtifact,
  resolveDropShareViewerUrl,
} from './clipboard-panel-model.js';
import { clipboardPanelStyles } from './clipboard-panel-styles.js';
import { DropsSearchUrlController } from './clipboard-panel-url-state.js';
import { DropAnnotationsController } from './drop-annotations-controller.js';
import { dropAnnotationSubject } from './drop-annotations-model.js';
import { renderMarkdownAnnotations, renderOverlayStage } from './drop-annotations-renderers.js';
import { dropAnnotationsStyles } from './drop-annotations-styles.js';
import { confirmDropDelete, deleteDrop } from './drop-delete.js';
import { DropFrameLinks } from './drop-frame-links.js';
import { DropToolsController } from './drop-tools-controller.js';
import { renderDropActions, renderDropBody } from './drop-tools-renderers.js';

const dropsQuery = resourceQuery<DropListResult>(Methods.DROP_LIST, {});

@customElement('clipboard-panel')
export class ClipboardPanel extends LitElement {
  static styles = [clipboardPanelStyles, markdownDocumentStyles, dropAnnotationsStyles];

  private readonly dropsController = new ResourceQueryController<DropListResult>(this);
  private readonly searchUrl = new DropsSearchUrlController(this, (q, drop, restore) => {
    this.searchQuery = q;
    this.selectedId = drop;
    if (drop && restore) {
      this.kindFilter = 'all';
      this.sourceFilter = '';
    }
  });
  private grantAbort: AbortController | undefined;
  private grantKey = '';
  private readonly markdown = new DropMarkdownLoader(readVerifiedArtifactPreview, () =>
    this.requestUpdate(),
  );
  private readonly tools = new DropToolsController(this, readVerifiedArtifactPreview);
  private readonly notes = new DropAnnotationsController(this);
  private readonly frameLinks = new DropFrameLinks(this, () => {
    this.grantKey = '';
    this.requestUpdate();
  });

  @state() private kindFilter: DropKindFilter = 'all';
  @state() private sourceFilter = '';
  @state() private searchQuery = '';
  @state() private selectedId = '';
  @state() private copiedId = '';
  @state() private deleteError = '';
  @state() private artifactGrant: DropArtifactGrant | null = null;
  @state() private artifactError = '';
  @state() private frameBlockedByCsp = false;
  @state() private markdownView: MarkdownDocumentView = 'rendered';

  private readonly onSecurityPolicyViolation = (event: SecurityPolicyViolationEvent): void => {
    if (!this.renderRoot.querySelector('iframe.frame')) return;
    if (
      isBlockedDropFrameViolation(
        event.effectiveDirective || event.violatedDirective,
        event.blockedURI,
        this.artifactGrant?.contentUrl,
        window.location.href,
      )
    ) {
      this.frameBlockedByCsp = true;
    }
  };

  override connectedCallback(): void {
    super.connectedCallback();
    this.dropsController.setQuery(dropsQuery);
    document.addEventListener('securitypolicyviolation', this.onSecurityPolicyViolation);
  }

  override disconnectedCallback(): void {
    document.removeEventListener('securitypolicyviolation', this.onSecurityPolicyViolation);
    this.grantAbort?.abort();
    this.grantAbort = undefined;
    this.grantKey = '';
    this.markdown.reset();
    super.disconnectedCallback();
  }

  protected override willUpdate(): void {
    const selected = this.resolveViewState().selected;
    const nextKey = dropArtifactKey(selected);
    if (nextKey !== this.grantKey) this.resetGrantState();
    const viewerUrl = selected?.artifact
      ? resolveDropShareViewerUrl(gatewayHttpOrigin(), selected, this.artifactGrant?.viewerUrl)
      : undefined;
    this.notes.setSubject(
      dropAnnotationSubject(selected, {
        title: selected ? dropTitle(selected) : '',
        url: viewerUrl,
        frameBlocked: this.frameBlockedByCsp,
        maxMarkdownBytes: MAX_PREVIEW_BYTES,
      }),
    );
    this.tools.sync({
      drop: selected,
      contentUrl: this.artifactGrant?.contentUrl,
      markdown: this.markdown.text,
    });
  }

  protected override updated(): void {
    const selected = this.resolveViewState().selected;
    this.ensureGrantLoaded(selected);
    if (
      selected?.artifact &&
      this.artifactGrant &&
      isFormattedMarkdownDrop(selected, MAX_PREVIEW_BYTES)
    ) {
      this.markdown.load({
        key: this.grantKey,
        url: this.artifactGrant.contentUrl,
        sha256: selected.artifact.sha256,
      });
    }
  }

  private resolveViewState() {
    return dropsViewState(
      this.dropsController.state.data?.drops ?? [],
      this.kindFilter,
      this.sourceFilter,
      this.searchQuery,
      this.selectedId,
    );
  }

  private resetGrantState(): void {
    this.artifactGrant = null;
    this.artifactError = '';
    this.frameBlockedByCsp = false;
    this.markdown.reset();
  }

  private ensureGrantLoaded(drop: DropItem | undefined): void {
    if (!drop?.artifact) {
      this.grantAbort?.abort();
      this.grantAbort = undefined;
      this.grantKey = '';
      this.resetGrantState();
      return;
    }
    const nextKey = dropArtifactKey(drop);
    if (this.grantKey === nextKey) return;
    this.grantAbort?.abort();
    this.grantKey = nextKey;
    this.resetGrantState();
    const abort = new AbortController();
    this.grantAbort = abort;
    void loadDropArtifactGrant(drop, abort.signal)
      .then((grant) => {
        if (abort.signal.aborted) return;
        this.artifactGrant = grant;
      })
      .catch((err: unknown) => {
        if (abort.signal.aborted) return;
        this.artifactError = err instanceof Error ? err.message : String(err);
      });
  }

  private async copyText(copyId: string, value: string): Promise<void> {
    try {
      await copyTextToClipboard(value);
      this.copiedId = copyId;
      window.setTimeout(() => {
        if (this.copiedId === copyId) this.copiedId = '';
      }, 1500);
    } catch {
      // Clipboard API may be unavailable in restricted contexts.
    }
  }

  private async deleteSelected(drop: DropItem): Promise<void> {
    if (!confirmDropDelete(dropTitle(drop))) return;
    this.deleteError = '';
    try {
      const { gateway } = await import('../../gateway-client.js');
      await deleteDrop(gateway, drop.id);
      if (this.resolveViewState().selected?.id === drop.id)
        this.searchUrl.select('', this.searchQuery);
    } catch (error) {
      this.deleteError = error instanceof Error ? error.message : String(error);
    }
  }

  private renderMarkdownBody(drop: DropItem, viewerUrl: string) {
    const state = this.markdown.state;
    if (state.status === 'error') {
      return html`<div class="error" data-testid="drops-markdown-error">
        ${state.message}
        <button class="btn" @click=${() => this.markdown.retry()}>Retry</button>
        <a class="btn" href=${viewerUrl} target="_blank" rel="noopener noreferrer">
          Open in new tab
        </a>
      </div>`;
    }
    if (state.status !== 'ready') return html`<div class="empty">Loading markdown…</div>`;
    const copyId = `${drop.id}:markdown`;
    return renderMarkdownAnnotations(
      this.notes,
      renderMarkdownDocument({
        markdown: state.text,
        view: this.markdownView,
        onViewChange: (view) => (this.markdownView = view),
        testIdPrefix: 'drops',
        actions: html`<button
          class="btn"
          data-testid="drops-copy-markdown"
          @click=${() => void this.copyText(copyId, state.text)}
        >
          ${this.copiedId === copyId ? 'Copied markdown' : 'Copy markdown'}
        </button>`,
      }),
    );
  }

  private renderArtifactBody(drop: DropItem, title: string) {
    const grant = this.artifactGrant;
    if (this.artifactError) return html`<div class="error">${this.artifactError}</div>`;
    if (!grant) return html`<div class="empty">Loading sandboxed artifact…</div>`;
    if (isImageArtifact(drop)) {
      return html`<div class="img-preview">
        ${renderOverlayStage(
          this.notes,
          html`<img src=${grant.contentUrl} alt=${title} />`,
          'image',
        )}
      </div>`;
    }
    if (isFormattedMarkdownDrop(drop, MAX_PREVIEW_BYTES))
      return this.renderMarkdownBody(drop, grant.viewerUrl);
    if (this.frameBlockedByCsp) {
      return html`<div class="frame-blocked">
        <div>
          Inline preview was blocked by this host's Content Security Policy
          (<code>frame-src</code>). Update Farmslot Desktop or open the drop in your browser.
        </div>
        <a class="btn primary" href=${grant.viewerUrl} target="_blank" rel="noopener noreferrer">
          Open in new tab
        </a>
      </div>`;
    }
    return html`${isMarkdownArtifact(drop)
      ? html`<div class="empty" data-testid="drops-markdown-raw-frame">
          Too large to format inline (${formatDropBytes(drop.artifact?.byteLength ?? 0)} &gt;
          ${formatDropBytes(MAX_PREVIEW_BYTES)}); showing the raw file.
        </div>`
      : nothing}${this.frameLinks.render(grant.contentUrl, title, (frame) =>
      renderOverlayStage(this.notes, frame, 'frame'),
    )}`;
  }

  private renderPreview(drop: DropItem | undefined, query: typeof this.dropsController.state) {
    const notice = dropPreviewNotice(query, !!this.selectedId && !drop);
    if (notice) return html`<div class=${query.error ? 'error' : 'empty'}>${notice}</div>`;
    if (!drop) {
      return html`<div class="empty">
        Select a drop to inspect it. Push files with
        <code>farmslot drop --file report.html --label "Report"</code>.
      </div>`;
    }

    const attribution = [drop.source ?? drop.principalId, drop.sourceKind]
      .filter(Boolean)
      .join(' · ');
    const title = dropTitle(drop);
    const canonicalViewerUrl = drop.artifact
      ? resolveDropShareViewerUrl(gatewayHttpOrigin(), drop, this.artifactGrant?.viewerUrl)
      : undefined;
    const webLink = drop.kind === 'link' ? dropLinkTarget(drop.text) : undefined;

    return html`
      <div class="preview-bar">
        <span class="badge">${dropKindBadge(drop)}</span>
        <div class="preview-title-wrap">
          <div class="preview-title">${title}</div>
          <div class="preview-meta">
            ${attribution}${drop.slug ? ` · /${drop.slug}` : ''}${drop.artifact
              ? ` · ${formatDropBytes(drop.artifact.byteLength)}`
              : ''}
            · ${new Date(drop.updatedAt ?? drop.createdAt).toLocaleString()}
          </div>
        </div>
        <div class="actions">
          ${renderDropActions(this.tools, this.notes)}
          ${drop.artifact && canonicalViewerUrl
            ? html`
                <button class="btn" @click=${() => void this.copyText(drop.id, canonicalViewerUrl)}>
                  ${this.copiedId === drop.id ? 'Copied link' : 'Copy link'}
                </button>
                ${this.artifactGrant
                  ? html`
                      <a
                        class="btn primary"
                        href=${this.artifactGrant.viewerUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        Open in new tab
                      </a>
                    `
                  : nothing}
              `
            : html`
                <button class="btn" @click=${() => void this.copyText(drop.id, drop.text)}>
                  ${this.copiedId === drop.id ? 'Copied' : 'Copy'}
                </button>
                ${webLink?.kind === 'web'
                  ? html`
                      <a
                        class="btn primary"
                        href=${webLink.url.toString()}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        Open link
                      </a>
                    `
                  : nothing}
              `}
          <button
            class="btn"
            data-testid="drops-delete"
            title="Delete this drop for everyone"
            @click=${() => void this.deleteSelected(drop)}
          >
            Delete
          </button>
        </div>
      </div>
      ${this.deleteError
        ? html`<div class="error" role="alert">${this.deleteError}</div>`
        : nothing}
      ${drop.artifact
        ? renderDropBody(this.tools, this.notes, this.renderArtifactBody(drop, title))
        : html`<div class="text-preview">
            <pre class="text-pre">${drop.text}</pre>
          </div>`}
    `;
  }

  override render() {
    const queryState = this.dropsController.state;
    const back = pageBackAction();
    const { drops, sources, activeSource, filtered, selected } = this.resolveViewState();

    return html`
      <div class="shell" data-testid="drops-panel">
        <section class="list-pane">
          <div class="toolbar">
            <div class="toolbar-head">
              ${back
                ? html`<button class="btn" data-testid="drops-back" @click=${back}>Back</button>`
                : nothing}
              <h2 class="heading">Drops</h2>
              <span class="count">${filtered.length} / ${drops.length}</span>
            </div>
            <input
              class="search"
              type="search"
              placeholder="Search drops, labels, tags, lanes, slugs…"
              .value=${this.searchQuery}
              @input=${(event: Event) => {
                this.searchQuery = (event.target as HTMLInputElement).value;
                this.searchUrl.sync(this.searchQuery);
              }}
            />
            <div class="pills">
              ${DROP_KIND_FILTERS.map(
                (entry) => html`
                  <button
                    class="pill ${this.kindFilter === entry.id ? 'active' : ''}"
                    @click=${() => {
                      this.searchUrl.select('', this.searchQuery);
                      this.kindFilter = entry.id;
                    }}
                  >
                    ${entry.label}
                  </button>
                `,
              )}
            </div>
            ${sources.length > 0
              ? html`
                  <div class="pills">
                    <button
                      class="pill source ${!activeSource ? 'active' : ''}"
                      @click=${() => {
                        this.searchUrl.select('', this.searchQuery);
                        this.sourceFilter = '';
                      }}
                    >
                      All lanes
                    </button>
                    ${sources.map(
                      (source) => html`
                        <button
                          class="pill source ${activeSource === source ? 'active' : ''}"
                          @click=${() => {
                            this.searchUrl.select('', this.searchQuery);
                            this.sourceFilter = activeSource === source ? '' : source;
                          }}
                        >
                          ${source}
                        </button>
                      `,
                    )}
                  </div>
                `
              : nothing}
          </div>
          ${queryState.error ? html`<div class="error">${queryState.error.message}</div>` : nothing}
          <div class="list">
            ${queryState.status === 'loading' && !queryState.data
              ? html`<div class="empty">Loading drops…</div>`
              : filtered.length === 0
                ? html`<div class="empty">
                    ${drops.length === 0
                      ? 'No drops yet. Agents share HTML boards, markdown, links, and snippets with `farmslot drop`.'
                      : 'No drops match the current filter.'}
                  </div>`
                : filtered.map((drop) => {
                    const meta = [
                      drop.source ?? drop.principalId,
                      drop.sourceKind,
                      drop.slug ? `/${drop.slug}` : undefined,
                      drop.artifact ? formatDropBytes(drop.artifact.byteLength) : undefined,
                    ]
                      .filter(Boolean)
                      .join(' · ');
                    return html`
                      <button
                        class="item ${selected?.id === drop.id ? 'selected' : ''}"
                        @click=${() => {
                          this.searchUrl.select(drop.id, this.searchQuery);
                        }}
                      >
                        <div class="item-top">
                          <span class="badge">${dropKindBadge(drop)}</span>
                          <span class="item-title">${dropTitle(drop)}</span>
                        </div>
                        <div class="item-meta">${meta}</div>
                        ${drop.tags?.length
                          ? html`<div class="tags">
                              ${drop.tags.map((tag) => html`<span class="tag">#${tag}</span>`)}
                            </div>`
                          : nothing}
                      </button>
                    `;
                  })}
          </div>
        </section>

        <section class="preview-pane">${this.renderPreview(selected, queryState)}</section>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'clipboard-panel': ClipboardPanel;
  }
}
