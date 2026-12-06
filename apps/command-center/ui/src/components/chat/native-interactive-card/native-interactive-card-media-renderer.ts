import { html, nothing } from 'lit';

import type { InteractiveMediaCard, InteractiveMediaItem } from '@farmslot/protocol';

import { gatewayMediaSrc, gatewayVideoSrc } from '../../shared/gateway-media-src.js';

import {
  renderCardLinks,
  renderOpenTargetButton,
} from './native-interactive-card-shared-renderers.js';
import type { MediaPinScope, NativeInteractiveCardHost } from './native-interactive-card-types.js';

export function renderMediaStrip(
  host: NativeInteractiveCardHost,
  items: readonly InteractiveMediaItem[],
  scope?: MediaPinScope,
) {
  if (!items.length) return nothing;
  return html`<div class="media-strip" data-testid="interactive-media-strip">
    ${items.map((item, index) => {
      const isVideo = item.kind === 'video';
      const mediaKey = `${item.runId}:${item.artifactPath}:${index}`;
      const failed = host.failedMediaKeys.has(mediaKey);
      // Defer video playback-grant requests until the operator explicitly clicks the tile.
      const imgUrl = isVideo ? undefined : host.artifactUrlFor(item, scope);
      const imgSrc =
        imgUrl === undefined
          ? ''
          : host.resolveArtifactUrl
            ? imgUrl
            : gatewayMediaSrc(imgUrl, 'url', () => host.markMediaFailed(mediaKey));
      return html`<button
        type="button"
        class="media-tile"
        data-testid="interactive-media-item"
        data-media-index=${index}
        data-media-kind=${item.kind}
        data-artifact-path=${item.artifactPath}
        @click=${(event: Event) =>
          host.openLightbox(
            item,
            scope,
            event.currentTarget instanceof HTMLElement ? event.currentTarget : null,
          )}
      >
        <span class="media-thumb-wrap">
          ${isVideo
            ? html`<span class="media-video-poster" data-testid="interactive-media-video-poster">
                <span class="media-video-play" aria-hidden="true">▶</span>
                <span class="media-video-meta">Play video</span>
              </span>`
            : html`<img
                class="media-thumb ${failed ? 'media-hidden' : ''}"
                src=${imgSrc}
                alt=${item.label}
                loading="lazy"
                @load=${() => host.clearMediaFailed(mediaKey)}
                @error=${() => host.markMediaFailed(mediaKey)}
              />`}
          ${failed
            ? html`<span
                class="media-unavailable"
                data-testid="interactive-media-unavailable"
                role="status"
              >
                <span aria-hidden="true">⚠</span>
                <span>Media unavailable</span>
              </span>`
            : nothing}
          <span class="media-kind-badge">${isVideo ? 'Video' : 'Image'}</span>
        </span>
        <span class="media-label">${item.label}</span>
        ${item.caption ? html`<span class="media-caption">${item.caption}</span>` : nothing}
      </button>`;
    })}
  </div>`;
}

export function renderMediaLightbox(host: NativeInteractiveCardHost) {
  const item = host.lightboxItem;
  if (!item) return nothing;
  const url = host.artifactUrlFor(item, host.lightboxScope);
  const onLightboxError = () => {
    host.lightboxMediaFailed = true;
  };
  const imgSrc = host.resolveArtifactUrl ? url : gatewayMediaSrc(url, 'url', onLightboxError);
  const vidSrc = host.resolveArtifactUrl ? url : gatewayVideoSrc(url, onLightboxError);
  return html`<div
    class="lightbox-backdrop"
    data-testid="interactive-media-lightbox"
    role="dialog"
    aria-modal="true"
    aria-label=${item.label}
    @click=${(event: Event) => {
      if (event.target === event.currentTarget) host.closeLightbox();
    }}
    @keydown=${(event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        host.closeLightbox();
      }
    }}
  >
    <div class="lightbox-dialog">
      <div class="header">
        <div class="header-main">
          <div class="eyebrow-row">
            <span class="pill">${item.kind === 'video' ? 'Video' : 'Image'}</span>
            <span class="pill pill--muted">${item.runId}</span>
          </div>
          <h4 class="title">${item.label}</h4>
          ${item.caption ? html`<p class="detail">${item.caption}</p>` : nothing}
        </div>
        <button
          type="button"
          class="btn btn--ghost"
          data-testid="interactive-media-lightbox-close"
          @click=${() => host.closeLightbox()}
        >
          Close
        </button>
      </div>
      <div class="lightbox-media-frame">
        ${item.kind === 'video'
          ? html`<video
              class="lightbox-media ${host.lightboxMediaFailed ? 'media-hidden' : ''}"
              src=${vidSrc}
              controls
              playsinline
              @loadeddata=${() => {
                host.lightboxMediaFailed = false;
              }}
              @error=${() => {
                host.lightboxMediaFailed = true;
              }}
            ></video>`
          : html`<img
              class="lightbox-media ${host.lightboxMediaFailed ? 'media-hidden' : ''}"
              src=${imgSrc}
              alt=${item.label}
              @load=${() => {
                host.lightboxMediaFailed = false;
              }}
              @error=${() => {
                host.lightboxMediaFailed = true;
              }}
            />`}
        ${host.lightboxMediaFailed
          ? html`<div
              class="lightbox-error"
              data-testid="interactive-media-lightbox-error"
              role="status"
            >
              Media artifact unavailable — unable to load ${item.artifactPath}.
            </div>`
          : nothing}
      </div>
      <span class="muted">${item.artifactPath}</span>
    </div>
  </div>`;
}

export function renderMediaCard(host: NativeInteractiveCardHost, card: InteractiveMediaCard) {
  return html`<section
    class="card"
    data-testid="native-interactive-card"
    data-card-kind="media"
    data-card-phase="open"
    aria-label=${card.title}
  >
    <div class="header">
      <div class="header-main">
        <div class="eyebrow-row">
          <span class="pill">Media</span>
          <span class="pill pill--muted"
            >${card.items.length} ${card.items.length === 1 ? 'item' : 'items'}</span
          >
        </div>
        <h4 class="title">${card.title}</h4>
        ${card.detail ? html`<p class="detail">${card.detail}</p>` : nothing}
      </div>
    </div>
    ${renderMediaStrip(host, card.items)} ${renderCardLinks(host, card, card.links)}
    <div class="footer">
      <div class="actions">
        ${renderOpenTargetButton(
          host,
          card,
          card.openTarget,
          'Open evidence',
          'interactive-media-open',
        )}
        <button
          type="button"
          class="btn btn--ghost"
          data-testid="interactive-card-dismiss"
          @click=${() => host.dismiss(card)}
        >
          Dismiss
        </button>
      </div>
    </div>
    ${renderMediaLightbox(host)}
  </section>`;
}
