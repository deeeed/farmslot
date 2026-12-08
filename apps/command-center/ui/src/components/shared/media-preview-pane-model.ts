import { html, nothing, type TemplateResult } from 'lit';

export type MediaPreviewBg = 'checker' | 'dark' | 'light';
export type MediaPreviewZoom = 'fit' | 'actual';
export type HtmlPreviewMode = 'preview' | 'source';

/** Strict sandbox policy for inline HTML preview: no scripts and no same-origin access. */
export const SANDBOXED_HTML_IFRAME_SANDBOX = 'allow-popups allow-popups-to-escape-sandbox';

export const AUDIO_PLAYBACK_RATES = [0.5, 1, 1.25, 1.5, 2] as const;
export const VIDEO_PLAYBACK_RATES = [0.5, 1, 1.5, 2] as const;

export function mediaPathBasename(filePath: string): string {
  const slash = filePath.lastIndexOf('/');
  return slash < 0 ? filePath : filePath.slice(slash + 1);
}

export function formatMediaByteSize(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatMediaDuration(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return '';
  const rounded = Math.floor(seconds);
  const hours = Math.floor(rounded / 3600);
  const minutes = Math.floor((rounded % 3600) / 60);
  const secs = rounded % 60;
  const mm = String(minutes).padStart(hours > 0 ? 2 : 1, '0');
  const ss = String(secs).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  if (typeof btoa === 'function') {
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }
  return Buffer.from(bytes).toString('base64');
}

export function hasPlayableSource(src: unknown): boolean {
  return src !== '' && src !== undefined && src !== null && src !== nothing;
}

export function renderMediaDownloadLink(
  href: unknown,
  filename: string,
  label = 'Download',
): TemplateResult | typeof nothing {
  if (!hasPlayableSource(href)) return nothing;
  return html`<a
    class="media-action-link"
    data-testid="media-preview-download"
    href=${href}
    download=${filename}
    >${label}</a
  >`;
}
