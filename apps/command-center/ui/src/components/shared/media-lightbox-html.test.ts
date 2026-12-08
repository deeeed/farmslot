import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { litBinding, litBindings, litText } from '../../testing/lit-text.js';
import { HTML_EXTS } from '../../utils/artifact-file-types.js';
import type { MdFetchEntry } from '../../utils/markdown.js';

import type { HtmlPreviewMode } from './media-lightbox-html.js';
import { renderHtmlLightboxItem, renderLightboxLoadError } from './media-lightbox-html.js';
import type { LightboxItem } from './media-lightbox-types.js';

globalThis.location = { href: 'http://localhost:5175/' } as Location;

mock.module('dompurify', {
  defaultExport: { sanitize: (value: string) => value },
});
mock.module('../diff-viewer/diff-review.js', { namedExports: {} });
mock.module('../../utils/artifact-html.js', {
  namedExports: {
    isolatedArtifactHtml: (source: string) =>
      `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'"></head><body>${source.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')}</body></html>`,
  },
});
const gatewayMedia = await import('./gateway-media-src.js');
mock.module('./gateway-media-src.js', {
  namedExports: {
    ...gatewayMedia,
    GatewayMediaDocument: class {
      async html(input: string) {
        return input;
      }
      dispose() {}
    },
    gatewayMediaSrc: (url: string) => url,
    gatewayVideoSrc: (url: string) => url,
  },
});
const gateway = await import('../../utils/gateway-origin.js');
let nextResponse: () => Response = () => new Response('', { status: 200 });
let fetchCount = 0;
mock.module('../../utils/gateway-origin.js', {
  namedExports: {
    ...gateway,
    gatewayHttpFetch: async () => {
      fetchCount += 1;
      return nextResponse();
    },
  },
});

const { MediaLightbox } = await import('./media-lightbox.js');

interface LightboxHarness {
  items: LightboxItem[];
  selectedIndex: number;
  open: boolean;
  _mdCache: Map<string, MdFetchEntry<string>>;
  _mdCacheVersion: number;
  _mediaDocuments: Map<string, { dispose(): void }>;
  _previewGeneration: number;
  _htmlBodies: Map<string, string>;
  _htmlKeys: Map<string, string>;
  _htmlPending: Set<string>;
  _shellViewKey: string;
  _htmlMode: HtmlPreviewMode;
  _resetView(): void;
  _renderMarkdownItem(item: LightboxItem): unknown;
  _renderHtmlItem(item: LightboxItem): unknown;
  _retryTextPreview(url: string, kind: 'markdown' | 'html' | 'json' | 'diff'): void;
}

function makeHarness(items: LightboxItem[]): LightboxHarness {
  const view = Object.create(MediaLightbox.prototype) as LightboxHarness;
  Object.assign(view, {
    requestUpdate: () => undefined,
    open: true,
    items,
    selectedIndex: 0,
    _mdCache: new Map(),
    _mdCacheVersion: 0,
    _mediaDocuments: new Map(),
    _previewGeneration: 0,
    _htmlBodies: new Map(),
    _htmlKeys: new Map(),
    _htmlPending: new Set(),
    _shellViewKey: 'default',
    _htmlMode: 'preview',
  });
  return view;
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
}

test('HTML_EXTS matches .html and .htm case-insensitively without matching non-HTML files', () => {
  assert.equal(HTML_EXTS.test('artifacts/report.html'), true);
  assert.equal(HTML_EXTS.test('artifacts/board.HTM'), true);
  assert.equal(HTML_EXTS.test('artifacts/review.md'), false);
  assert.equal(HTML_EXTS.test('artifacts/report.html.txt'), false);
});

test('media-lightbox surfaces the gateway 404 explanation body and retries cleanly on click', async () => {
  const item: LightboxItem = {
    url: '/api/run-artifact?runId=run-1&path=artifacts%2Freview.md',
    path: 'artifacts/review.md',
    purpose: 'review',
  };
  const view = makeHarness([item]);
  fetchCount = 0;
  nextResponse = () =>
    new Response('This artifact is not synced to the gateway yet (run is still active).', {
      status: 404,
      headers: { 'Content-Type': 'text/plain' },
    });

  view._renderMarkdownItem(item);
  await flushMicrotasks();

  const errorTemplate = view._renderMarkdownItem(item);
  const errorText = litText(errorTemplate);
  assert.match(
    errorText,
    /Failed to load: This artifact is not synced to the gateway yet \(run is still active\)\./,
  );
  assert.doesNotMatch(errorText, /Failed to load: HTTP 404/);
  assert.match(errorText, /data-testid="artifact-retry"/);
  assert.equal(fetchCount, 1);

  // Clicking Retry clears the cached error and re-fetches.
  nextResponse = () => new Response('# Loaded after retry\n', { status: 200 });
  const retryHandler = litBinding(errorTemplate, '@click=') as (() => void) | undefined;
  assert.equal(typeof retryHandler, 'function');
  retryHandler!();
  await flushMicrotasks();

  assert.equal(fetchCount, 2);
  const loaded = view._mdCache.get(item.url);
  assert.equal(loaded?.status, 'ok');
  assert.match(loaded.data, /Loaded after retry/);
});

test('media-lightbox falls back to HTTP status when a 404 response has an empty or HTML body', async () => {
  const item: LightboxItem = {
    url: '/api/run-artifact?runId=run-2&path=artifacts%2Fmissing.md',
    path: 'artifacts/missing.md',
    purpose: 'review',
  };
  const view = makeHarness([item]);
  nextResponse = () =>
    new Response('<html><body>404 Not Found</body></html>', {
      status: 404,
      headers: { 'Content-Type': 'text/html' },
    });

  view._renderMarkdownItem(item);
  await flushMicrotasks();

  const errorText = litText(view._renderMarkdownItem(item));
  assert.match(errorText, /Failed to load: HTTP 404/);
});

test('media-lightbox renders HTML artifacts in a strict sandboxed iframe with Preview | Source toggle', async () => {
  const rawHtml = '<h1>Review Board</h1><script>alert(1)</script><p>Safe body</p>';
  const item: LightboxItem = {
    url: '/api/run-artifact?runId=run-3&path=artifacts%2Fboard.html',
    path: 'artifacts/board.html',
    purpose: 'report',
  };
  const view = makeHarness([item]);
  nextResponse = () =>
    new Response(rawHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });

  // Initial load triggers fetch and defaults to Preview mode.
  view._renderHtmlItem(item);
  await flushMicrotasks();

  const previewTemplate = view._renderHtmlItem(item);
  const previewMarkup = litText(previewTemplate);
  assert.match(previewMarkup, /data-testid="html-mode-preview"/);
  assert.match(previewMarkup, /data-testid="html-mode-source"/);
  assert.match(previewMarkup, /<iframe[\s\S]*data-testid="html-preview-frame"/);
  assert.match(previewMarkup, /sandbox="allow-popups allow-popups-to-escape-sandbox"/);
  assert.match(previewMarkup, /referrerpolicy="no-referrer"/);
  assert.doesNotMatch(previewMarkup, /allow-same-origin/);
  assert.doesNotMatch(previewMarkup, /allow-scripts/);
  assert.doesNotMatch(previewMarkup, /data-testid="html-source-view"/);
  const srcdoc = litBinding(previewTemplate, '.srcdoc=') as string | undefined;
  assert.ok(srcdoc);
  assert.match(srcdoc, /<h1>Review Board<\/h1>/);
  assert.doesNotMatch(srcdoc, /<script>/i);

  // Clicking Source switches to formatted raw source view.
  const clicks = litBindings(previewTemplate, '@click=') as Array<() => void>;
  assert.equal(clicks.length, 2);
  clicks[1]();
  assert.equal(view._htmlMode, 'source');

  const sourceTemplate = view._renderHtmlItem(item);
  const sourceMarkup = litText(sourceTemplate);
  assert.match(sourceMarkup, /data-testid="html-source-view"/);
  assert.match(sourceMarkup, /<h1>Review Board<\/h1><script>alert\(1\)<\/script><p>Safe body<\/p>/);
  assert.doesNotMatch(sourceMarkup, /<iframe/);

  // Clicking Preview returns to the sandboxed iframe.
  const sourceClicks = litBindings(sourceTemplate, '@click=') as Array<() => void>;
  sourceClicks[0]();
  assert.equal(view._htmlMode, 'preview');
  assert.match(litText(view._renderHtmlItem(item)), /data-testid="html-preview-frame"/);

  // Navigating / resetting view always restores Preview mode.
  view._htmlMode = 'source';
  view._resetView();
  assert.equal(view._htmlMode, 'preview');
});

test('renderHtmlLightboxItem and renderLightboxLoadError expose Retry on HTML load errors', () => {
  let retried = 0;
  const tpl = renderHtmlLightboxItem({
    item: { url: '/a.html', path: 'artifacts/a.html', purpose: 'report' },
    entry: { status: 'err', error: 'No retained artifact bundle is available for this run yet.' },
    rawSource: undefined,
    mode: 'preview',
    downloadHref: '/a.html',
    reportClaims: '',
    onModeChange: () => undefined,
    onRetry: () => {
      retried += 1;
    },
  });
  const text = litText(tpl);
  assert.match(text, /No retained artifact bundle is available for this run yet\./);
  assert.match(text, /data-testid="artifact-retry"/);
  const retry = litBinding(
    renderLightboxLoadError('boom', () => {
      retried += 1;
    }),
    '@click=',
  ) as () => void;
  retry();
  assert.equal(retried, 1);
});
