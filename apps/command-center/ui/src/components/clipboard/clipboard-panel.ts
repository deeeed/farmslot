import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  type Clip,
  type ClipArtifactGrant,
  clipLinkTarget,
  type ClipListResult,
  clipViewerPath,
  Methods,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';
import { gatewayHttpOrigin } from '../../utils/gateway-origin.js';
import { loadClipArtifactGrant } from '../shared/gateway-media-src.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import {
  clipBadgeLabel,
  CLIPBOARD_KIND_FILTERS,
  type ClipboardKindFilter,
  deriveClipboardSources,
  filterClipboardItems,
  formatClipBytes,
  isImageArtifact,
} from './clipboard-panel-model.js';

const clipsQuery = resourceQuery<ClipListResult>(Methods.CLIP_LIST, {});

@customElement('clipboard-panel')
export class ClipboardPanel extends LitElement {
  static styles = css`
    :host {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
      color: ${unsafeCSS(colors.textPrimary)};
      font-family: inherit;
    }
    .shell {
      display: grid;
      grid-template-columns: minmax(300px, 380px) 1fr;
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
  `;

  private readonly clipsController = new ResourceQueryController<ClipListResult>(this);
  private grantAbort: AbortController | undefined;
  private grantKey = '';

  @state() private kindFilter: ClipboardKindFilter = 'all';
  @state() private sourceFilter = '';
  @state() private searchQuery = '';
  @state() private selectedId = '';
  @state() private copiedId = '';
  @state() private artifactGrant: ClipArtifactGrant | null = null;
  @state() private artifactError = '';

  override connectedCallback(): void {
    super.connectedCallback();
    this.clipsController.setQuery(clipsQuery);
  }

  override disconnectedCallback(): void {
    this.grantAbort?.abort();
    this.grantAbort = undefined;
    super.disconnectedCallback();
  }

  private ensureGrantLoaded(clip: Clip | undefined): void {
    if (!clip?.artifact) {
      this.grantAbort?.abort();
      this.grantAbort = undefined;
      this.grantKey = '';
      this.artifactGrant = null;
      this.artifactError = '';
      return;
    }
    const nextKey = `${clip.id}:${clip.artifact.sha256}`;
    if (this.grantKey === nextKey) return;
    this.grantAbort?.abort();
    this.grantKey = nextKey;
    this.artifactGrant = null;
    this.artifactError = '';
    const abort = new AbortController();
    this.grantAbort = abort;
    void loadClipArtifactGrant(clip, abort.signal)
      .then((grant) => {
        if (abort.signal.aborted) return;
        this.artifactGrant = grant;
      })
      .catch((err: unknown) => {
        if (abort.signal.aborted) return;
        this.artifactError = err instanceof Error ? err.message : String(err);
      });
  }

  private async copyText(clipId: string, value: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(value);
      this.copiedId = clipId;
      window.setTimeout(() => {
        if (this.copiedId === clipId) this.copiedId = '';
      }, 1500);
    } catch {
      // Clipboard API may be unavailable in restricted contexts.
    }
  }

  private renderPreview(clip: Clip | undefined) {
    if (!clip) {
      return html`<div class="empty">
        Select a clip or artifact to inspect it. Push files with
        <code>farmslot clip --file report.html --label "Report"</code>.
      </div>`;
    }

    const attribution = [clip.source ?? clip.principalId, clip.sourceKind]
      .filter(Boolean)
      .join(' · ');
    const title = clip.label ?? clip.artifact?.fileName ?? (clip.kind === 'link' ? 'Link' : 'Clip');
    const canonicalViewerUrl = clip.artifact
      ? `${gatewayHttpOrigin()}${clipViewerPath(clip)}`
      : undefined;
    const webLink = clip.kind === 'link' ? clipLinkTarget(clip.text) : undefined;

    return html`
      <div class="preview-bar">
        <span class="badge">${clipBadgeLabel(clip)}</span>
        <div class="preview-title-wrap">
          <div class="preview-title">${title}</div>
          <div class="preview-meta">
            ${attribution}${clip.slug ? ` · /${clip.slug}` : ''}${clip.artifact
              ? ` · ${formatClipBytes(clip.artifact.byteLength)}`
              : ''}
            · ${new Date(clip.updatedAt ?? clip.createdAt).toLocaleString()}
          </div>
        </div>
        <div class="actions">
          ${clip.artifact && canonicalViewerUrl
            ? html`
                <button class="btn" @click=${() => void this.copyText(clip.id, canonicalViewerUrl)}>
                  ${this.copiedId === clip.id ? 'Copied link' : 'Copy link'}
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
                <button class="btn" @click=${() => void this.copyText(clip.id, clip.text)}>
                  ${this.copiedId === clip.id ? 'Copied' : 'Copy'}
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

      ${clip.artifact
        ? this.artifactError
          ? html`<div class="error">${this.artifactError}</div>`
          : !this.artifactGrant
            ? html`<div class="empty">Loading sandboxed artifact…</div>`
            : isImageArtifact(clip)
              ? html`<div class="img-preview">
                  <img src=${this.artifactGrant.contentUrl} alt=${title} />
                </div>`
              : html`<iframe
                  class="frame"
                  sandbox="allow-scripts"
                  src=${this.artifactGrant.contentUrl}
                  title=${title}
                ></iframe>`
        : html`<div class="text-preview">
            <pre class="text-pre">${clip.text}</pre>
          </div>`}
    `;
  }

  override render() {
    const queryState = this.clipsController.state;
    const clips = queryState.data?.clips ?? [];
    const sources = deriveClipboardSources(clips);
    const activeSource =
      this.sourceFilter && sources.includes(this.sourceFilter) ? this.sourceFilter : '';
    const filtered = filterClipboardItems(clips, {
      kind: this.kindFilter,
      source: activeSource,
      search: this.searchQuery,
    });
    const selected = filtered.find((clip) => clip.id === this.selectedId) ?? filtered[0];
    this.ensureGrantLoaded(selected);

    return html`
      <div class="shell" data-testid="clipboard-panel">
        <section class="list-pane">
          <div class="toolbar">
            <div class="toolbar-head">
              <h2 class="heading">Clipboard &amp; Artifacts</h2>
              <span class="count">${filtered.length} / ${clips.length}</span>
            </div>
            <input
              class="search"
              type="search"
              placeholder="Search labels, tags, lanes, slugs…"
              .value=${this.searchQuery}
              @input=${(event: Event) => {
                this.searchQuery = (event.target as HTMLInputElement).value;
              }}
            />
            <div class="pills">
              ${CLIPBOARD_KIND_FILTERS.map(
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
              ? html`<div class="empty">Loading clips…</div>`
              : filtered.length === 0
                ? html`<div class="empty">
                    ${clips.length === 0
                      ? 'No clips yet. Agents send artifacts, links, and snippets with `farmslot clip`.'
                      : 'No clips match the current filter.'}
                  </div>`
                : filtered.map((clip) => {
                    const title =
                      clip.label ??
                      clip.artifact?.fileName ??
                      (clip.kind === 'link' ? clip.text : 'Clip');
                    const meta = [
                      clip.source ?? clip.principalId,
                      clip.sourceKind,
                      clip.slug ? `/${clip.slug}` : undefined,
                      clip.artifact ? formatClipBytes(clip.artifact.byteLength) : undefined,
                    ]
                      .filter(Boolean)
                      .join(' · ');
                    return html`
                      <button
                        class="item ${selected?.id === clip.id ? 'selected' : ''}"
                        @click=${() => {
                          this.selectedId = clip.id;
                        }}
                      >
                        <div class="item-top">
                          <span class="badge">${clipBadgeLabel(clip)}</span>
                          <span class="item-title">${title}</span>
                        </div>
                        <div class="item-meta">${meta}</div>
                        ${clip.tags?.length
                          ? html`<div class="tags">
                              ${clip.tags.map((tag) => html`<span class="tag">#${tag}</span>`)}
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
