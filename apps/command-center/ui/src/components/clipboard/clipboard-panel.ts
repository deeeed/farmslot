import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  type ClipListResult,
  type DropArtifactGrant,
  type DropItem,
  dropLinkTarget,
  Methods,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';
import { gatewayHttpOrigin } from '../../utils/gateway-origin.js';
import { loadDropArtifactGrant } from '../shared/gateway-media-src.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import {
  deriveDropSources,
  DROP_KIND_FILTERS,
  dropBadgeLabel,
  type DropKindFilter,
  filterDropItems,
  formatDropBytes,
  isBlockedDropFrameViolation,
  isImageArtifact,
  resolveDropShareViewerUrl,
} from './clipboard-panel-model.js';

// Keep querying clip.list on the wire for zero-downtime rolling deploys against older gateways;
// Methods.DROP_LIST is registered on new gateways and clients can switch once all gateways run this release.
const dropsQuery = resourceQuery<ClipListResult>(Methods.CLIP_LIST, {});

@customElement('clipboard-panel')
export class ClipboardPanel extends LitElement {
  static styles = css`
    :host {
      display: flex;
      flex-direction: column;
      flex: 1;
      height: 100%;
      min-height: 0;
      color: ${unsafeCSS(colors.textPrimary)};
      font-family: inherit;
    }
    .shell {
      display: grid;
      grid-template-columns: minmax(300px, 380px) 1fr;
      grid-template-rows: minmax(0, 1fr);
      gap: 0;
      flex: 1;
      min-height: 0;
    }
    @media (max-width: 900px) {
      .shell {
        grid-template-columns: 1fr;
        grid-template-rows: minmax(220px, 42%) 1fr;
      }
    }
    .list-pane {
      display: flex;
      flex-direction: column;
      min-height: 0;
      border-right: 1px solid ${unsafeCSS(colors.bgCardHover)};
      background: ${unsafeCSS(colors.bgSurface)};
    }
    .toolbar {
      display: flex;
      flex-direction: column;
      gap: ${unsafeCSS(spacing.sm)};
      padding: ${unsafeCSS(spacing.md)};
      border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
    }
    .toolbar-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: ${unsafeCSS(spacing.sm)};
    }
    .heading {
      margin: 0;
      font-size: 14px;
      font-weight: 700;
    }
    .count {
      font-size: 11px;
      color: ${unsafeCSS(colors.textMuted)};
    }
    .search {
      width: 100%;
      box-sizing: border-box;
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textPrimary)};
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: ${unsafeCSS(radii.sm)};
      padding: 6px 10px;
      font-size: 12px;
      outline: none;
    }
    .search:focus {
      border-color: ${unsafeCSS(colors.accent)};
    }
    .pills {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .pill {
      appearance: none;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textSecondary)};
      border-radius: ${unsafeCSS(radii.sm)};
      padding: 3px 8px;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
    }
    .pill.active {
      background: ${unsafeCSS(colors.accent)};
      border-color: ${unsafeCSS(colors.accent)};
      color: #0b0e14;
    }
    .pill.source.active {
      background: color-mix(in srgb, ${unsafeCSS(colors.accent)} 20%, transparent);
      color: ${unsafeCSS(colors.accentHover)};
    }
    .list {
      flex: 1;
      overflow-y: auto;
      padding: ${unsafeCSS(spacing.sm)};
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .item {
      text-align: left;
      width: 100%;
      appearance: none;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textPrimary)};
      border-radius: ${unsafeCSS(radii.md)};
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 6px;
      cursor: pointer;
    }
    .item:hover {
      border-color: ${unsafeCSS(colors.textMuted)};
    }
    .item.selected {
      border-color: ${unsafeCSS(colors.accent)};
      background: color-mix(in srgb, ${unsafeCSS(colors.accent)} 10%, ${unsafeCSS(colors.bgCard)});
    }
    .item-top {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .badge {
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.05em;
      padding: 2px 6px;
      border-radius: 4px;
      background: color-mix(in srgb, ${unsafeCSS(colors.accent)} 18%, transparent);
      color: ${unsafeCSS(colors.accentHover)};
      border: 1px solid color-mix(in srgb, ${unsafeCSS(colors.accent)} 40%, transparent);
      flex-shrink: 0;
    }
    .item-title {
      font-size: 13px;
      font-weight: 600;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
    }
    .item-meta {
      font-size: 11px;
      color: ${unsafeCSS(colors.textMuted)};
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .tags {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
    }
    .tag {
      font-size: 10px;
      color: ${unsafeCSS(colors.textSecondary)};
      background: ${unsafeCSS(colors.bgSurface)};
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: 999px;
      padding: 1px 6px;
    }
    .preview-pane {
      display: flex;
      flex-direction: column;
      min-height: 0;
      background: ${unsafeCSS(colors.bgBase)};
    }
    .preview-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
      padding: 10px 16px;
      background: ${unsafeCSS(colors.bgSurface)};
      border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
    }
    .preview-title-wrap {
      flex: 1;
      min-width: 180px;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .preview-title {
      font-size: 14px;
      font-weight: 700;
    }
    .preview-meta {
      font-size: 11px;
      color: ${unsafeCSS(colors.textMuted)};
    }
    .actions {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .btn {
      appearance: none;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textPrimary)};
      border-radius: ${unsafeCSS(radii.sm)};
      padding: 6px 10px;
      font-size: 12px;
      font-weight: 600;
      text-decoration: none;
      cursor: pointer;
    }
    .btn.primary {
      background: ${unsafeCSS(colors.accent)};
      border-color: ${unsafeCSS(colors.accent)};
      color: #0b0e14;
    }
    .frame {
      flex: 1;
      width: 100%;
      border: 0;
      background: #ffffff;
    }
    .img-preview {
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      overflow: auto;
    }
    .img-preview img {
      max-width: 100%;
      max-height: 100%;
      border-radius: 8px;
    }
    .text-preview {
      flex: 1;
      overflow: auto;
      padding: 20px;
    }
    .text-pre {
      margin: 0;
      white-space: pre-wrap;
      word-break: break-word;
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: 13px;
      line-height: 1.55;
      background: ${unsafeCSS(colors.bgCard)};
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: ${unsafeCSS(radii.md)};
      padding: 16px;
    }
    .empty {
      padding: 28px 20px;
      color: ${unsafeCSS(colors.textMuted)};
      font-size: 13px;
      line-height: 1.5;
    }
    .error {
      padding: 12px 16px;
      color: ${unsafeCSS(colors.statusFail)};
      font-size: 12px;
    }
    .frame-blocked {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 12px;
      padding: 28px 24px;
      color: ${unsafeCSS(colors.textSecondary)};
      font-size: 13px;
      line-height: 1.5;
    }
  `;

  private readonly dropsController = new ResourceQueryController<ClipListResult>(this);
  private grantAbort: AbortController | undefined;
  private grantKey = '';

  @state() private kindFilter: DropKindFilter = 'all';
  @state() private sourceFilter = '';
  @state() private searchQuery = '';
  @state() private selectedId = '';
  @state() private copiedId = '';
  @state() private artifactGrant: DropArtifactGrant | null = null;
  @state() private artifactError = '';
  @state() private frameBlockedByCsp = false;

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
    super.disconnectedCallback();
  }

  protected override willUpdate(): void {
    const selected = this.resolveViewState().selected;
    const nextKey = selected?.artifact ? `${selected.id}:${selected.artifact.sha256}` : '';
    if (nextKey !== this.grantKey) {
      this.artifactGrant = null;
      this.artifactError = '';
      this.frameBlockedByCsp = false;
    }
  }

  protected override updated(): void {
    this.ensureGrantLoaded(this.resolveViewState().selected);
  }

  private resolveViewState(): {
    drops: DropItem[];
    sources: string[];
    activeSource: string;
    filtered: DropItem[];
    selected: DropItem | undefined;
  } {
    const drops = this.dropsController.state.data?.clips ?? [];
    const sources = deriveDropSources(drops);
    const activeSource =
      this.sourceFilter && sources.includes(this.sourceFilter) ? this.sourceFilter : '';
    const filtered = filterDropItems(drops, {
      kind: this.kindFilter,
      source: activeSource,
      search: this.searchQuery,
    });
    const selected = filtered.find((drop) => drop.id === this.selectedId) ?? filtered[0];
    return { drops, sources, activeSource, filtered, selected };
  }

  private ensureGrantLoaded(drop: DropItem | undefined): void {
    if (!drop?.artifact) {
      this.grantAbort?.abort();
      this.grantAbort = undefined;
      this.grantKey = '';
      if (this.artifactGrant !== null) this.artifactGrant = null;
      if (this.artifactError !== '') this.artifactError = '';
      if (this.frameBlockedByCsp) this.frameBlockedByCsp = false;
      return;
    }
    const nextKey = `${drop.id}:${drop.artifact.sha256}`;
    if (this.grantKey === nextKey) return;
    this.grantAbort?.abort();
    this.grantKey = nextKey;
    if (this.artifactGrant !== null) this.artifactGrant = null;
    if (this.artifactError !== '') this.artifactError = '';
    if (this.frameBlockedByCsp) this.frameBlockedByCsp = false;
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

  private async copyText(dropId: string, value: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(value);
      this.copiedId = dropId;
      window.setTimeout(() => {
        if (this.copiedId === dropId) this.copiedId = '';
      }, 1500);
    } catch {
      // Clipboard API may be unavailable in restricted contexts.
    }
  }

  private renderPreview(drop: DropItem | undefined) {
    if (!drop) {
      return html`<div class="empty">
        Select a drop to inspect it. Push files with
        <code>farmslot drop --file report.html --label "Report"</code>.
      </div>`;
    }

    const attribution = [drop.source ?? drop.principalId, drop.sourceKind]
      .filter(Boolean)
      .join(' · ');
    const title = drop.label ?? drop.artifact?.fileName ?? (drop.kind === 'link' ? 'Link' : 'Drop');
    const canonicalViewerUrl = drop.artifact
      ? resolveDropShareViewerUrl(gatewayHttpOrigin(), drop, this.artifactGrant?.viewerUrl)
      : undefined;
    const webLink = drop.kind === 'link' ? dropLinkTarget(drop.text) : undefined;

    return html`
      <div class="preview-bar">
        <span class="badge">${dropBadgeLabel(drop)}</span>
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
        </div>
      </div>

      ${drop.artifact
        ? this.artifactError
          ? html`<div class="error">${this.artifactError}</div>`
          : !this.artifactGrant
            ? html`<div class="empty">Loading sandboxed artifact…</div>`
            : isImageArtifact(drop)
              ? html`<div class="img-preview">
                  <img src=${this.artifactGrant.contentUrl} alt=${title} />
                </div>`
              : this.frameBlockedByCsp
                ? html`<div class="frame-blocked">
                    <div>
                      Inline preview was blocked by this host's Content Security Policy
                      (<code>frame-src</code>). Update Farmslot Desktop or open the drop in your
                      browser.
                    </div>
                    <a
                      class="btn primary"
                      href=${this.artifactGrant.viewerUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Open in new tab
                    </a>
                  </div>`
                : html`<iframe
                    class="frame"
                    sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
                    src=${this.artifactGrant.contentUrl}
                    title=${title}
                  ></iframe>`
        : html`<div class="text-preview">
            <pre class="text-pre">${drop.text}</pre>
          </div>`}
    `;
  }

  override render() {
    const queryState = this.dropsController.state;
    const { drops, sources, activeSource, filtered, selected } = this.resolveViewState();

    return html`
      <div class="shell" data-testid="drops-panel">
        <section class="list-pane">
          <div class="toolbar">
            <div class="toolbar-head">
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
              }}
            />
            <div class="pills">
              ${DROP_KIND_FILTERS.map(
                (entry) => html`
                  <button
                    class="pill ${this.kindFilter === entry.id ? 'active' : ''}"
                    @click=${() => {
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
                    const title =
                      drop.label ??
                      drop.artifact?.fileName ??
                      (drop.kind === 'link' ? drop.text : 'Drop');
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
                          this.selectedId = drop.id;
                        }}
                      >
                        <div class="item-top">
                          <span class="badge">${dropBadgeLabel(drop)}</span>
                          <span class="item-title">${title}</span>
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

        <section class="preview-pane">${this.renderPreview(selected)}</section>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'clipboard-panel': ClipboardPanel;
  }
}
