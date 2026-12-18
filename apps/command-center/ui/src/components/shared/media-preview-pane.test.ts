import assert from 'node:assert/strict';
import { test } from 'node:test';

import { litBinding, litBindings, litText } from '../../testing/lit-text.js';

import {
  formatMediaByteSize,
  formatMediaDuration,
  type HtmlPreviewMode,
  renderAudioVideoPreviewPane,
  renderHtmlPreviewPane,
  renderImagePreviewPane,
  renderInlineMediaElement,
  renderMediaFallbackPane,
  renderPdfPreviewPane,
  utf8ToBase64,
} from './media-preview-pane.js';

test('formatMediaDuration and formatMediaByteSize format readable values cleanly', () => {
  assert.equal(formatMediaDuration(undefined), '');
  assert.equal(formatMediaDuration(0), '');
  assert.equal(formatMediaDuration(83), '1:23');
  assert.equal(formatMediaDuration(3665), '1:01:05');
  assert.equal(formatMediaByteSize(undefined), '');
  assert.equal(formatMediaByteSize(512), '512 B');
  assert.equal(formatMediaByteSize(2048), '2.0 KB');
  assert.equal(formatMediaByteSize(5 * 1024 * 1024), '5.0 MB');
  assert.equal(utf8ToBase64('<svg/>'), 'PHN2Zy8+');
});

test('renderImagePreviewPane renders canvas bg, zoom, metadata, download, and error states', () => {
  let selectedBg = 'checker';
  let selectedZoom = 'fit';
  const tpl = renderImagePreviewPane({
    path: 'screenshots/after.png',
    kind: 'image',
    src: '/api/file?slotId=s1&path=screenshots%2Fafter.png',
    sizeBytes: 4096,
    bg: 'checker',
    zoom: 'fit',
    dimensions: { width: 1280, height: 720 },
    downloadHref: '/api/file?slotId=s1&path=screenshots%2Fafter.png',
    onSelectBg: (bg) => {
      selectedBg = bg;
    },
    onSelectZoom: (zoom) => {
      selectedZoom = zoom;
    },
  });
  const text = litText(tpl);
  assert.match(text, /data-testid="media-preview-image"/);
  assert.match(text, /1280 × 720/);
  assert.match(text, /image\/png/);
  assert.match(text, /4\.0 KB/);
  assert.match(text, /data-testid="media-preview-download"/);
  assert.match(text, /<img/);

  // litBindings yields outer template bindings (zoom fit/actual) before nested .map() bindings (checker/dark/light).
  const clicks = litBindings(tpl, '@click=') as Array<() => void>;
  clicks[1]();
  clicks[3]();
  assert.equal(selectedBg, 'dark');
  assert.equal(selectedZoom, 'actual');

  const errorText = litText(
    renderImagePreviewPane({
      path: 'broken.png',
      kind: 'image',
      src: '/broken.png',
      bg: 'dark',
      zoom: 'fit',
      loadError: 'Unable to decode image preview.',
      onSelectBg: () => undefined,
      onSelectZoom: () => undefined,
    }),
  );
  assert.match(errorText, /role="alert"/);
  assert.match(errorText, /Unable to decode image preview\./);
  assert.doesNotMatch(errorText, /<img/);
});

test('renderAudioVideoPreviewPane renders audio and video controls, playback rate, and loading states', () => {
  const audioText = litText(
    renderAudioVideoPreviewPane({
      path: 'audio/memo.wav',
      kind: 'audio',
      src: '/api/file?slotId=s1&path=audio%2Fmemo.wav',
      sizeBytes: 1024 * 1024,
      rate: 1.25,
      duration: 95,
      onSelectRate: () => undefined,
    }),
  );
  assert.match(audioText, /data-testid=media-preview-audio/);
  assert.match(audioText, /<audio/);
  assert.match(audioText, /audio\/wav/);
  assert.match(audioText, /1:35/);
  assert.match(audioText, /1\.0 MB/);
  assert.match(audioText, /data-testid=media-preview-rate-1\.25/);

  const videoLoading = litText(
    renderAudioVideoPreviewPane({
      path: 'clips/walkthrough.mp4',
      kind: 'video',
      src: '',
      rate: 1,
      onSelectRate: () => undefined,
    }),
  );
  assert.match(videoLoading, /Loading video…/);
  assert.doesNotMatch(videoLoading, /<video/);

  const videoReady = litText(
    renderAudioVideoPreviewPane({
      path: 'clips/walkthrough.mp4',
      kind: 'video',
      src: '/api/file?slotId=s1&path=clips%2Fwalkthrough.mp4',
      rate: 1.5,
      duration: 125,
      dimensions: { width: 1920, height: 1080 },
      onSelectRate: () => undefined,
    }),
  );
  assert.match(videoReady, /<video/);
  assert.match(videoReady, /1920 × 1080/);
  assert.match(videoReady, /2:05/);
  assert.match(videoReady, /video\/mp4/);
});

test('renderPdfPreviewPane renders PDF iframe with open/download actions and error state', () => {
  const ready = litText(
    renderPdfPreviewPane({
      path: 'docs/spec.pdf',
      src: '/api/file?slotId=s1&path=docs%2Fspec.pdf',
      sizeBytes: 256 * 1024,
    }),
  );
  assert.match(ready, /data-testid=media-preview-pdf/);
  assert.match(ready, /data-testid="media-pdf-frame"/);
  assert.match(ready, /application\/pdf/);
  assert.match(ready, /256\.0 KB/);
  assert.match(ready, /data-testid="media-pdf-open"/);
  assert.match(ready, /Download PDF/);

  const loading = litText(renderPdfPreviewPane({ path: 'docs/spec.pdf', src: '' }));
  assert.match(loading, /Loading PDF…/);
  assert.doesNotMatch(loading, /<iframe/);

  const errored = litText(
    renderPdfPreviewPane({
      path: 'docs/spec.pdf',
      src: '/api/file?slotId=s1&path=docs%2Fspec.pdf',
      loadError: 'PDF stream unavailable.',
    }),
  );
  assert.match(errored, /PDF stream unavailable\./);
  assert.doesNotMatch(errored, /<iframe/);
});

test('renderHtmlPreviewPane enforces strict iframe sandbox and toggles cleanly between Preview and Source', () => {
  let mode: HtmlPreviewMode = 'preview';
  const rawHtml = '<h1>Board</h1><script>alert(1)</script>';
  const sanitized = '<!doctype html><html><body><h1>Board</h1></body></html>';

  const previewTpl = renderHtmlPreviewPane({
    path: 'reports/board.html',
    sanitizedHtml: sanitized,
    rawSource: rawHtml,
    mode,
    downloadHref: '/api/file?slotId=s1&path=reports%2Fboard.html',
    onModeChange: (next) => {
      mode = next;
    },
  });
  const previewText = litText(previewTpl);
  assert.match(previewText, /data-testid="html-mode-preview"/);
  assert.match(previewText, /data-testid="html-mode-source"/);
  assert.match(previewText, /<iframe[\s\S]*data-testid="html-preview-frame"/);
  assert.match(previewText, /sandbox="allow-popups allow-popups-to-escape-sandbox"/);
  assert.match(previewText, /referrerpolicy="no-referrer"/);
  assert.doesNotMatch(previewText, /allow-same-origin/);
  assert.doesNotMatch(previewText, /allow-scripts/);
  assert.equal(litBinding(previewTpl, '.srcdoc='), sanitized);

  const clicks = litBindings(previewTpl, '@click=') as Array<() => void>;
  assert.equal(clicks.length, 3);
  assert.match(
    previewText,
    /<preview-fullscreen-frame[\s\S]*title="Fullscreen preview \(Esc to exit\)"/,
  );
  clicks[1]();
  assert.equal(mode, 'source');

  const sourceText = litText(
    renderHtmlPreviewPane({
      path: 'reports/board.html',
      sanitizedHtml: sanitized,
      rawSource: rawHtml,
      mode,
      onModeChange: (next) => {
        mode = next;
      },
    }),
  );
  assert.match(sourceText, /data-testid="html-source-view"/);
  assert.match(sourceText, /<h1>Board<\/h1><script>alert\(1\)<\/script>/);
  assert.doesNotMatch(sourceText, /<iframe/);
});

test('renderMediaFallbackPane renders honest fallback card with download and retry actions', () => {
  let retried = 0;
  const tpl = renderMediaFallbackPane({
    path: 'dist/archive.zip',
    sizeBytes: 3 * 1024 * 1024,
    downloadHref: '/api/file?slotId=s1&path=dist%2Farchive.zip',
    onRetry: () => {
      retried += 1;
    },
  });
  const text = litText(tpl);
  assert.match(text, /data-testid="media-preview-fallback"/);
  assert.match(text, /archive\.zip/);
  assert.match(text, /inline preview is not available/i);
  assert.match(text, /3\.0 MB/);
  assert.match(text, /Download file/);
  const retry = litBinding(tpl, '@click=') as () => void;
  retry();
  assert.equal(retried, 1);
});

test('renderInlineMediaElement renders compact image, video, and audio tags with failure class support', () => {
  const imgText = litText(
    renderInlineMediaElement({
      kind: 'image',
      src: '/thumb.png',
      alt: 'Thumb',
      className: 'media-thumb',
      hidden: true,
    }),
  );
  assert.match(imgText, /<img/);
  assert.match(imgText, /media-thumb media-hidden/);

  const videoText = litText(
    renderInlineMediaElement({
      kind: 'video',
      src: '/clip.mp4',
      alt: 'Clip',
      className: 'lightbox-media',
    }),
  );
  assert.match(videoText, /<video/);
  assert.match(videoText, /playsinline/);

  const audioText = litText(
    renderInlineMediaElement({
      kind: 'audio',
      src: '/note.mp3',
      alt: 'Note',
    }),
  );
  assert.match(audioText, /<audio/);
});
