import assert from 'node:assert/strict';
import { test } from 'node:test';

import { inferMimeTypeFromPath } from '../../utils/artifact-file-types.js';

import {
  classifyWorkspaceFile,
  dispatchWorkspaceFilePreview,
  isBinaryMediaPath,
  isInlineMediaPreviewKind,
  isNonTextWorkspaceFile,
  isTabularPath,
  supportsPreviewSourceToggle,
} from './workspace-file-preview.js';

test('classifyWorkspaceFile classifies media, HTML, markdown, code, and binary files consistently', () => {
  assert.equal(classifyWorkspaceFile('assets/logo.png'), 'image');
  assert.equal(classifyWorkspaceFile('assets/photo.JPEG'), 'image');
  assert.equal(classifyWorkspaceFile('assets/icon.bmp'), 'image');
  assert.equal(classifyWorkspaceFile('assets/vector.svg'), 'svg');
  assert.equal(classifyWorkspaceFile('recordings/voice.wav'), 'audio');
  assert.equal(classifyWorkspaceFile('recordings/track.mp3'), 'audio');
  assert.equal(classifyWorkspaceFile('recordings/demo.mp4'), 'video');
  assert.equal(classifyWorkspaceFile('recordings/demo.MOV'), 'video');
  assert.equal(classifyWorkspaceFile('docs/manual.pdf'), 'pdf');
  assert.equal(classifyWorkspaceFile('reports/board.html'), 'html');
  assert.equal(classifyWorkspaceFile('reports/index.HTM'), 'html');
  assert.equal(classifyWorkspaceFile('docs/README.md'), 'markdown');
  assert.equal(classifyWorkspaceFile('docs/guide.mdx'), 'markdown');
  assert.equal(classifyWorkspaceFile('src/app.ts'), 'code');
  assert.equal(classifyWorkspaceFile('package.json'), 'code');
  assert.equal(classifyWorkspaceFile('build/bundle.zip'), 'binary');
  assert.equal(classifyWorkspaceFile('bin/module.wasm'), 'binary');
});

test('classifyWorkspaceFile honors explicit mediaKind, mimeType, and binary/base64 metadata', () => {
  assert.equal(classifyWorkspaceFile({ path: 'blob', mediaKind: 'video' }), 'video');
  assert.equal(classifyWorkspaceFile({ path: 'blob', mimeType: 'application/pdf' }), 'pdf');
  assert.equal(
    classifyWorkspaceFile({ path: 'blob', mimeType: 'text/html; charset=utf-8' }),
    'html',
  );
  assert.equal(classifyWorkspaceFile({ path: 'blob', mimeType: 'image/svg+xml' }), 'svg');
  assert.equal(classifyWorkspaceFile({ path: 'blob', mimeType: 'image/png' }), 'image');
  assert.equal(classifyWorkspaceFile({ path: 'blob', mimeType: 'audio/ogg' }), 'audio');
  assert.equal(classifyWorkspaceFile({ path: 'blob', encoding: 'base64' }), 'binary');
  assert.equal(classifyWorkspaceFile({ path: 'blob', binary: true }), 'binary');
});

test('path helpers and MIME inference stay aligned with shared artifact-file-types', () => {
  assert.equal(isBinaryMediaPath('shot.png'), true);
  assert.equal(isBinaryMediaPath('clip.mp4'), true);
  assert.equal(isBinaryMediaPath('note.wav'), true);
  assert.equal(isBinaryMediaPath('spec.pdf'), true);
  assert.equal(isBinaryMediaPath('icon.svg'), false);
  assert.equal(isBinaryMediaPath('page.html'), false);

  assert.equal(isNonTextWorkspaceFile('archive.zip'), true);
  assert.equal(isNonTextWorkspaceFile('spec.pdf'), true);
  assert.equal(isNonTextWorkspaceFile('page.html'), false);
  assert.equal(isNonTextWorkspaceFile('icon.svg'), false);
  assert.equal(isNonTextWorkspaceFile('src/index.ts'), false);

  assert.equal(isInlineMediaPreviewKind('pdf'), true);
  assert.equal(isInlineMediaPreviewKind('html'), true);
  assert.equal(isInlineMediaPreviewKind('markdown'), false);
  assert.equal(isInlineMediaPreviewKind('code'), false);

  assert.equal(supportsPreviewSourceToggle('html'), true);
  assert.equal(supportsPreviewSourceToggle('svg'), true);
  assert.equal(supportsPreviewSourceToggle('markdown'), true);
  assert.equal(supportsPreviewSourceToggle('image'), false);

  assert.equal(inferMimeTypeFromPath('docs/spec.pdf'), 'application/pdf');
  assert.equal(inferMimeTypeFromPath('assets/logo.webp'), 'image/webp');
  assert.equal(inferMimeTypeFromPath('reports/stats.csv'), 'text/csv');
  assert.equal(inferMimeTypeFromPath('reports/stats.TSV'), 'text/tab-separated-values');
  assert.equal(inferMimeTypeFromPath('Makefile'), undefined);

  assert.equal(isTabularPath('reports/stats.csv'), true);
  assert.equal(isTabularPath('reports/stats.TSV'), true);
  assert.equal(isTabularPath('reports/stats.json'), false);
  // Tabular files remain 'code' in WorkspaceFilePreviewKind so existing switches stay exhaustive.
  assert.equal(classifyWorkspaceFile('reports/stats.csv'), 'code');
});

test('dispatchWorkspaceFilePreview routes media, HTML, markdown, code, binary, and line jumps accurately', () => {
  const handlers = {
    media: (kind: string) => `media:${kind}`,
    markdown: () => 'markdown',
    code: (kind: string) => `code:${kind}`,
    binary: () => 'binary',
  };

  assert.equal(dispatchWorkspaceFilePreview('a.png', {}, handlers), 'media:image');
  assert.equal(dispatchWorkspaceFilePreview('a.wav', {}, handlers), 'media:audio');
  assert.equal(dispatchWorkspaceFilePreview('a.mp4', {}, handlers), 'media:video');
  assert.equal(dispatchWorkspaceFilePreview('a.pdf', {}, handlers), 'media:pdf');
  assert.equal(dispatchWorkspaceFilePreview('a.html', {}, handlers), 'media:html');
  assert.equal(dispatchWorkspaceFilePreview('a.html', { line: 12 }, handlers), 'code:html');
  assert.equal(
    dispatchWorkspaceFilePreview(
      'a.html',
      { htmlView: 'source', delegateHtmlSourceToPane: false },
      handlers,
    ),
    'code:html',
  );
  assert.equal(
    dispatchWorkspaceFilePreview('a.svg', { svgView: 'preview' }, handlers),
    'media:svg',
  );
  assert.equal(dispatchWorkspaceFilePreview('a.svg', { svgView: 'source' }, handlers), 'code:svg');
  assert.equal(dispatchWorkspaceFilePreview('a.svg', { line: 4 }, handlers), 'code:svg');
  assert.equal(
    dispatchWorkspaceFilePreview('README.md', { markdownView: 'rendered' }, handlers),
    'markdown',
  );
  assert.equal(
    dispatchWorkspaceFilePreview('README.md', { markdownView: 'raw' }, handlers),
    'code:markdown',
  );
  assert.equal(dispatchWorkspaceFilePreview('README.md', { line: 9 }, handlers), 'code:markdown');
  assert.equal(dispatchWorkspaceFilePreview('bundle.zip', {}, handlers), 'binary');
  assert.equal(dispatchWorkspaceFilePreview('src/index.ts', {}, handlers), 'code:code');
});
