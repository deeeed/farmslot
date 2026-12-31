import { html, nothing } from 'lit';

import { type ScreenshotCaption, withoutAgentPreviews } from '@farmslot/adapter-sdk/evidence';

import { gatewayMediaSrc, gatewayVideoSrc } from './gateway-media-src.js';
import { mediaLightboxFileType, mediaLightboxFileTypeBadge } from './media-lightbox-model.js';
import type { LightboxItem, LightboxPair } from './media-lightbox-types.js';
import { captionFor, renderScreenshotBar } from './screenshot-caption.js';

export function lightboxScreenshotCaption(item: LightboxItem): ScreenshotCaption | null {
  if (mediaLightboxFileType(item) !== 'image') return null;
  return item.screenshot ?? captionFor(item.path, item.evidenceModel);
}

/** Every item but the agent copies of screenshots listed here; the open one always shows. */
export function lightboxShownIndices(items: readonly LightboxItem[], selected: number): number[] {
  const shown = new Set(withoutAgentPreviews(items, (item) => item.path));
  return items.flatMap((item, i) => (i === selected || shown.has(item) ? [i] : []));
}

/** Both sides of an image comparison, below it. */
export function renderPairScreenshotBars({ before, after, kind }: LightboxPair) {
  const captions = [lightboxScreenshotCaption(before), lightboxScreenshotCaption(after)];
  if (kind !== 'image' || !captions.some(Boolean)) return nothing;
  return html`<div class="shot-bars">
    ${renderScreenshotBar(captions[0] ?? null, 'Before')}${renderScreenshotBar(
      captions[1] ?? null,
      'After',
    )}
  </div>`;
}

export function renderLightboxFilmstrip(
  items: readonly LightboxItem[],
  visible: readonly number[],
  selectedIdx: number,
  navigate: (index: number) => void,
) {
  return html`
    <div class="ml-filmstrip">
      ${visible.map((i) => {
        const candidate = items[i]!;
        return html`
          <button
            class="ml-film-item ${i === selectedIdx ? 'selected' : ''}"
            @click=${() => navigate(i)}
            title=${lightboxScreenshotCaption(candidate)?.title ?? candidate.path}
          >
            ${mediaLightboxFileType(candidate) === 'image'
              ? html`<div class="ml-film-thumb-wrap">
                  <img
                    class="ml-film-thumb"
                    src=${gatewayMediaSrc(candidate.url)}
                    alt=${candidate.path}
                    loading="lazy"
                  /><span class="ml-film-type">IMAGE</span>
                </div>`
              : mediaLightboxFileType(candidate) === 'video'
                ? html`<div class="ml-film-thumb-wrap">
                    <video
                      class="ml-film-thumb"
                      src=${gatewayVideoSrc(candidate.url)}
                      muted
                      preload="metadata"
                    ></video
                    ><span class="ml-film-type">VIDEO</span>
                  </div>`
                : mediaLightboxFileType(candidate) === 'markdown'
                  ? html`<div class="ml-film-thumb-wrap">
                      <div class="ml-film-thumb ml-film-md">
                        MD<br /><span
                          >${(candidate.path.split('/').pop() ?? '').replace(/\.[^.]+$/, '')}</span
                        >
                      </div>
                      <span class="ml-film-type">MD</span>
                    </div>`
                  : mediaLightboxFileType(candidate) === 'json'
                    ? html`<div class="ml-film-thumb-wrap">
                        <div class="ml-film-thumb ml-film-md">
                          JSON<br /><span
                            >${(candidate.path.split('/').pop() ?? '').replace(
                              /\.[^.]+$/,
                              '',
                            )}</span
                          >
                        </div>
                        <span class="ml-film-type">JSON</span>
                      </div>`
                    : html`<div class="ml-film-thumb-wrap">
                        <div class="ml-film-thumb ml-film-fallback">${candidate.purpose}</div>
                        <span class="ml-film-type"
                          >${mediaLightboxFileTypeBadge(mediaLightboxFileType(candidate))}</span
                        >
                      </div>`}
            <span class="ml-film-idx">${i + 1}</span>
          </button>
        `;
      })}
    </div>
  `;
}

export function renderLightboxPairFilmstrip(
  pairs: readonly LightboxPair[],
  selected: number,
  navigate: (index: number) => void,
) {
  return html`
    <div class="ml-filmstrip">
      ${pairs.map(
        (p, i) => html`
          <button
            class="ml-film-item ml-film-pair ${i === selected ? 'selected' : ''}"
            @click=${() => navigate(i)}
            title=${p.stem}
          >
            <div class="ml-film-pair-row">
              ${p.kind === 'image'
                ? html`<img
                      class="ml-film-thumb ml-film-half"
                      src=${gatewayMediaSrc(p.before.url)}
                      alt=${p.before.path}
                      loading="lazy"
                    />
                    <img
                      class="ml-film-thumb ml-film-half"
                      src=${gatewayMediaSrc(p.after.url)}
                      alt=${p.after.path}
                      loading="lazy"
                    />`
                : html`<video
                      class="ml-film-thumb ml-film-half"
                      src=${gatewayVideoSrc(p.before.url)}
                      muted
                      preload="metadata"
                    ></video>
                    <video
                      class="ml-film-thumb ml-film-half"
                      src=${gatewayVideoSrc(p.after.url)}
                      muted
                      preload="metadata"
                    ></video>`}
            </div>
            <span class="ml-film-idx">${p.stem.slice(0, 18)}</span>
          </button>
        `,
      )}
    </div>
  `;
}
