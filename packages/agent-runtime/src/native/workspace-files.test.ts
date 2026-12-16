import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  readWorkspaceFile,
  WORKSPACE_IMAGE_LIMIT,
  WORKSPACE_INLINE_IMAGE_LIMIT,
  WORKSPACE_PDF_LIMIT,
} from './workspace-files.js';
import { nativeWorkspaceResolve } from './workspace-resolve.js';

const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

test('readWorkspaceFile returns base64 for small raster images and metadata for medium raster images', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'ws-media-img-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  await writeFile(path.join(root, 'logo.png'), TINY_PNG);
  await writeFile(path.join(root, 'photo.jpeg'), Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x01]));
  await writeFile(path.join(root, 'banner.webp'), Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00]));
  await writeFile(
    path.join(root, 'medium.png'),
    Buffer.alloc(WORKSPACE_INLINE_IMAGE_LIMIT + 1024, 0x42),
  );
  await writeFile(path.join(root, 'huge.png'), Buffer.alloc(WORKSPACE_IMAGE_LIMIT + 1, 0x42));

  const png = await readWorkspaceFile(root, 'logo.png');
  assert.equal(png.encoding, 'base64');
  assert.equal(png.mimeType, 'image/png');
  assert.equal(png.mediaKind, 'image');
  assert.equal(png.content, TINY_PNG.toString('base64'));
  assert.equal(png.sizeBytes, TINY_PNG.length);
  assert.equal(png.truncated, false);
  assert.equal(png.totalLines, 0);

  const jpeg = await readWorkspaceFile(root, 'photo.jpeg');
  assert.equal(jpeg.encoding, 'base64');
  assert.equal(jpeg.mimeType, 'image/jpeg');
  assert.equal(jpeg.mediaKind, 'image');

  const webp = await readWorkspaceFile(root, 'banner.webp');
  assert.equal(webp.encoding, 'base64');
  assert.equal(webp.mimeType, 'image/webp');
  assert.equal(webp.mediaKind, 'image');

  const medium = await readWorkspaceFile(root, 'medium.png');
  assert.equal(medium.encoding, undefined);
  assert.equal(medium.content, '');
  assert.equal(medium.mimeType, 'image/png');
  assert.equal(medium.mediaKind, 'image');
  assert.equal(medium.sizeBytes, WORKSPACE_INLINE_IMAGE_LIMIT + 1024);

  await assert.rejects(readWorkspaceFile(root, 'huge.png'), /Image exceeds 4 MB preview limit/);
});

test('readWorkspaceFile reads SVG as UTF-8 text and returns metadata-only for audio/video', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'ws-media-av-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const svgText = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16">\n</svg>\n';
  await writeFile(path.join(root, 'icon.svg'), svgText, 'utf8');
  await writeFile(path.join(root, 'clip.wav'), Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x01]));
  await writeFile(path.join(root, 'demo.mp4'), Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74]));
  await writeFile(path.join(root, 'voice.opus'), Buffer.from([0x4f, 0x67, 0x67, 0x53, 0x00]));
  await writeFile(path.join(root, 'capture.mov'), Buffer.from([0x00, 0x00, 0x00, 0x14]));

  const svg = await readWorkspaceFile(root, 'icon.svg');
  assert.equal(svg.encoding, 'utf8');
  assert.equal(svg.mimeType, 'image/svg+xml');
  assert.equal(svg.mediaKind, 'svg');
  assert.equal(svg.content, svgText);
  assert.equal(svg.totalLines, 2);

  const wav = await readWorkspaceFile(root, 'clip.wav');
  assert.equal(wav.content, '');
  assert.equal(wav.mediaKind, 'audio');
  assert.equal(wav.mimeType, 'audio/wav');
  assert.equal(wav.sizeBytes, 6);
  assert.equal(wav.totalLines, 0);

  const mp4 = await readWorkspaceFile(root, 'demo.mp4');
  assert.equal(mp4.content, '');
  assert.equal(mp4.mediaKind, 'video');
  assert.equal(mp4.mimeType, 'video/mp4');
  assert.equal(mp4.sizeBytes, 6);

  const opus = await readWorkspaceFile(root, 'voice.opus');
  assert.equal(opus.mediaKind, 'audio');
  assert.equal(opus.mimeType, 'audio/opus');

  const mov = await readWorkspaceFile(root, 'capture.mov');
  assert.equal(mov.mediaKind, 'video');
  assert.equal(mov.mimeType, 'video/quicktime');
});

test('readWorkspaceFile rejects non-media binaries, traversal, symlinks, and special files', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'ws-media-sec-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  await writeFile(path.join(root, 'logo.png'), TINY_PNG);
  execFileSync('mkfifo', [path.join(root, 'pipe')]);
  await writeFile(path.join(root, 'archive.zip'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]));
  await writeFile(path.join(root, 'module.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
  await symlink(path.join(root, 'logo.png'), path.join(root, 'linked.png'));

  await assert.rejects(readWorkspaceFile(root, 'archive.zip'), /Binary files cannot be displayed/);
  await assert.rejects(readWorkspaceFile(root, 'module.wasm'), /Binary files cannot be displayed/);
  await assert.rejects(readWorkspaceFile(root, 'pipe'), /Select a regular file/);
  await assert.rejects(readWorkspaceFile(root, 'linked.png'), /symlinks are not readable/i);
  await assert.rejects(readWorkspaceFile(root, '../escape.png'), /outside workspace/i);
  await assert.rejects(readWorkspaceFile(root, '.git/config'), /outside workspace/i);
  await assert.rejects(readWorkspaceFile(root, '/etc/passwd'), /relative workspace path/i);
});

test('readWorkspaceFile streams bounded PDFs as media metadata', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'ws-media-pdf-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Real PDFs carry binary streams; the NUL keeps this one from decoding as text.
  await writeFile(path.join(root, 'explainer.pdf'), Buffer.from('%PDF-1.4\n%\0\xff\n', 'latin1'));
  await writeFile(path.join(root, 'huge.pdf'), '');
  await truncate(path.join(root, 'huge.pdf'), WORKSPACE_PDF_LIMIT + 1);

  const pdf = await readWorkspaceFile(root, 'explainer.pdf');
  assert.deepEqual(
    { content: pdf.content, mediaKind: pdf.mediaKind, mimeType: pdf.mimeType },
    { content: '', mediaKind: 'pdf', mimeType: 'application/pdf' },
  );
  await assert.rejects(readWorkspaceFile(root, 'huge.pdf'), /PDF exceeds 32 MB preview limit/);
});

test('readWorkspaceFile lists a directory without symlinks, special files, or .git', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'ws-dir-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'docs', 'nested'), { recursive: true });
  await mkdir(path.join(root, 'docs', '.git'));
  await writeFile(path.join(root, 'docs', 'readme.md'), '# hi\n');
  await symlink(path.join(root, 'docs', 'readme.md'), path.join(root, 'docs', 'alias.md'));
  await symlink(path.join(root, 'docs'), path.join(root, 'docs-link'));
  execFileSync('mkfifo', [path.join(root, 'docs', 'pipe')]);

  const listing = await readWorkspaceFile(root, 'docs/');
  assert.equal(listing.content, '');
  assert.deepEqual(listing.directory, {
    entries: [
      { path: 'docs/nested', name: 'nested', directory: true },
      { path: 'docs/readme.md', name: 'readme.md', directory: false },
    ],
    truncated: false,
  });
  assert.deepEqual(
    (await readWorkspaceFile(root, '.')).directory?.entries.map((entry) => entry.path),
    ['docs'],
  );
  await assert.rejects(readWorkspaceFile(root, 'docs-link'), /symlinks are not readable/i);
  // Chat links to a folder resolve like file links, so the preview can list it.
  assert.deepEqual(
    (await nativeWorkspaceResolve(root, ['docs', 'docs/', 'docs-link', 'docs/readme.md'])).resolved,
    [path.join(root, 'docs'), path.join(root, 'docs'), null, path.join(root, 'docs/readme.md')],
  );
  await assert.rejects(readWorkspaceFile(root, 'docs/../..'), /outside workspace/i);
});
