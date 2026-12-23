import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { litBinding, litBindings, litText } from '../../testing/lit-text.js';

import type { SlotView } from './slot-view.js';
import type { SlotMediaView } from './slot-view-media-renderer.js';
import type { OpenFile } from './slot-view-model.js';

globalThis.location = {
  href: 'http://localhost:5175/',
  hash: '',
  host: 'localhost:5175',
  hostname: 'localhost',
  origin: 'http://localhost:5175',
  pathname: '/',
  port: '5175',
  protocol: 'http:',
  search: '',
} as Location;

mock.module('../../gateway-client.js', {
  namedExports: {
    gateway: {
      connectionState: 'disconnected',
      connectionEpoch: 0,
      onConnectionChange: () => () => undefined,
      request: async () => undefined,
    },
  },
});

mock.module('../../utils/artifact-html.js', {
  namedExports: {
    isolatedArtifactHtml: (source: string) =>
      `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'"></head><body>${source.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')}</body></html>`,
  },
});

const gatewayMedia = await import('../shared/gateway-media-src.js');
mock.module('../shared/gateway-media-src.js', {
  namedExports: {
    ...gatewayMedia,
    gatewayMediaSrc: (url: string) => url,
    gatewayVideoSrc: (url: string) => url,
  },
});

const { setSlotViewMedia, slotViewMedia } = await import('./slot-view-media-renderer.js');
const { renderEditor, renderEditorHeader } = await import('./slot-view-source-renderers.js');

interface SlotViewPreviewHarness {
  slotId: string;
  _isLive: boolean;
  _activeFile: string;
  _openFiles: Array<{ path: string; type: 'file' | 'diff'; pinned: boolean }>;
  _files: Map<string, string>;
  _fileDrafts: Map<string, { editedContent: string }>;
  _diffs: Map<string, string>;
  _media: Map<string, SlotMediaView>;
  _prNumber: number | null;
  _branchDiffBase: string;
  _showInlineComments: boolean;
  _revealLine: number;
  _diagnostics: [];
  _editorRevision: number;
  _isChangedFile: () => boolean;
  _getCommentThreadsForFile: () => [];
  _toggleEditorMode: () => void;
  _handleGlyphClick: () => void;
  _handleOpenFile: () => void;
}

function makeSlotView(activePath: string, files: Record<string, string> = {}): SlotView {
  const harness: SlotViewPreviewHarness = {
    slotId: 'slot-1',
    _isLive: false,
    _activeFile: activePath,
    _openFiles: [{ path: activePath, type: 'file', pinned: false }],
    _files: new Map(Object.entries(files)),
    _fileDrafts: new Map(),
    _diffs: new Map(),
    _media: new Map(),
    _prNumber: null,
    _branchDiffBase: 'main',
    _showInlineComments: false,
    _revealLine: 0,
    _diagnostics: [],
    _editorRevision: 0,
    _isChangedFile: () => false,
    _getCommentThreadsForFile: () => [],
    _toggleEditorMode: () => undefined,
    _handleGlyphClick: () => undefined,
    _handleOpenFile: () => undefined,
  };
  return Object.assign(Object.create(null), harness) as SlotView;
}

const shownFile = (view: SlotView): OpenFile => view._openFiles[0]!;

test('#slot renders image, video, audio, and PDF files through shared media-preview-pane', () => {
  const imgView = makeSlotView('assets/shot.png');
  const imgMarkup = litText(renderEditor(imgView, shownFile(imgView)));
  assert.match(imgMarkup, /data-testid="slot-media-image"/);
  assert.match(imgMarkup, /\/api\/file\?slotId=slot-1&path=assets%2Fshot\.png/);
  assert.match(imgMarkup, /image\/png/);
  assert.doesNotMatch(imgMarkup, /<code-viewer/);
  assert.doesNotMatch(
    litText(renderEditorHeader(imgView, shownFile(imgView))),
    /data-testid="file-save"/,
  );

  const videoView = makeSlotView('captures/demo.mp4');
  const videoMarkup = litText(renderEditor(videoView, shownFile(videoView)));
  assert.match(videoMarkup, /data-testid=slot-media-video/);
  assert.match(videoMarkup, /<video/);
  assert.match(videoMarkup, /video\/mp4/);

  const audioView = makeSlotView('captures/memo.wav');
  const audioMarkup = litText(renderEditor(audioView, shownFile(audioView)));
  assert.match(audioMarkup, /data-testid=slot-media-audio/);
  assert.match(audioMarkup, /<audio/);
  assert.match(audioMarkup, /audio\/wav/);

  const pdfView = makeSlotView('docs/report.pdf');
  const pdfMarkup = litText(renderEditor(pdfView, shownFile(pdfView)));
  assert.match(pdfMarkup, /data-testid=slot-media-pdf/);
  assert.match(pdfMarkup, /data-testid="media-pdf-frame"/);
  assert.match(pdfMarkup, /application\/pdf/);
  assert.doesNotMatch(pdfMarkup, /<code-viewer/);
});

test('#slot renders HTML files in a strict sandboxed iframe with Preview | Source toggle to code-viewer', () => {
  const htmlView = makeSlotView('reports/board.html', {
    'reports/board.html': '<h1>Slot Report</h1><script>evil()</script>',
  });
  const previewTpl = renderEditor(htmlView, shownFile(htmlView));
  const previewMarkup = litText(previewTpl);
  assert.match(previewMarkup, /data-testid=slot-media-html/);
  assert.match(previewMarkup, /data-testid="html-mode-preview"/);
  assert.match(previewMarkup, /data-testid="html-mode-source"/);
  assert.match(previewMarkup, /data-testid="html-preview-frame"/);
  assert.match(previewMarkup, /sandbox="allow-popups allow-popups-to-escape-sandbox"/);
  assert.match(previewMarkup, /referrerpolicy="no-referrer"/);
  assert.doesNotMatch(previewMarkup, /allow-same-origin/);
  assert.doesNotMatch(previewMarkup, /allow-scripts/);
  const srcdoc = litBinding(previewTpl, '.srcdoc=') as string;
  assert.match(srcdoc, /<h1>Slot Report<\/h1>/);
  assert.doesNotMatch(srcdoc, /<script>/i);

  // Switch to Source mode -> mounts code-viewer inside the HTML preview pane.
  const clicks = litBindings(previewTpl, '@click=') as Array<() => void>;
  clicks[1]();
  assert.equal(slotViewMedia(htmlView, 'reports/board.html').previewMode, 'source');
  const sourceMarkup = litText(renderEditor(htmlView, shownFile(htmlView)));
  assert.match(sourceMarkup, /<code-viewer/);
  assert.doesNotMatch(sourceMarkup, /<iframe/);
});

test('#slot renders SVG preview with Preview | Source header toggle and honest binary fallback for archives', () => {
  const svgView = makeSlotView('assets/icon.svg', {
    'assets/icon.svg':
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
  });
  const svgHeader = litText(renderEditorHeader(svgView, shownFile(svgView)));
  assert.match(svgHeader, /data-testid="slot-svg-preview"/);
  assert.match(svgHeader, /data-testid="slot-svg-source"/);
  const svgPreview = litText(renderEditor(svgView, shownFile(svgView)));
  assert.match(svgPreview, /data-testid="slot-media-image"/);
  assert.match(svgPreview, /data:image\/svg\+xml;base64,/);

  setSlotViewMedia(svgView, 'assets/icon.svg', { previewMode: 'source' });
  assert.match(litText(renderEditor(svgView, shownFile(svgView))), /<code-viewer/);

  const binaryView = makeSlotView('dist/app.zip');
  const binaryMarkup = litText(renderEditor(binaryView, shownFile(binaryView)));
  assert.match(binaryMarkup, /data-testid="media-preview-fallback"/);
  assert.match(binaryMarkup, /Download file/);
  assert.doesNotMatch(binaryMarkup, /<code-viewer/);
});
