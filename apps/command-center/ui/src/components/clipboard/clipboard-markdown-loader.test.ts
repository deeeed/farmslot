import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { DropArtifactContentType } from '@farmslot/protocol';

import { DropMarkdownLoader, type DropMarkdownRead } from './clipboard-markdown-loader.js';
import {
  isFormattedMarkdownDrop,
  isMarkdownArtifact,
  MARKDOWN_RENDER_MAX_BYTES,
} from './clipboard-panel-model.js';

interface PendingRead {
  url: string;
  signal: AbortSignal;
  resolve: (text: string) => void;
  reject: (error: Error) => void;
}

function controlledReads() {
  const pending: PendingRead[] = [];
  const read: DropMarkdownRead = (url, _sha256, signal) =>
    new Promise<Uint8Array>((resolve, reject) => {
      pending.push({
        url,
        signal,
        resolve: (text) => resolve(new TextEncoder().encode(text)),
        reject,
      });
    });
  return { pending, read };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const request = (key: string) => ({
  key,
  url: `/api/drops/${key}/content`,
  sha256: 'a'.repeat(64),
});

test('isMarkdownArtifact matches only text/markdown artifacts', () => {
  const artifact = (contentType: DropArtifactContentType) => ({
    artifact: { contentType, byteLength: 1, sha256: 'a'.repeat(64), path: '/x' },
  });
  assert.equal(isMarkdownArtifact(artifact('text/markdown')), true);
  assert.equal(isMarkdownArtifact(artifact('text/html')), false);
  assert.equal(isMarkdownArtifact(artifact('image/svg+xml')), false);
  assert.equal(isMarkdownArtifact(artifact('image/png')), false);
  assert.equal(isMarkdownArtifact({}), false);
});

test('Markdown up to the verified preview cap formats inline; a larger one keeps the raw frame', () => {
  const sized = (contentType: DropArtifactContentType, byteLength: number) => ({
    artifact: { contentType, byteLength, sha256: 'a'.repeat(64), path: '/x' },
  });
  assert.equal(MARKDOWN_RENDER_MAX_BYTES, 512 * 1024);
  assert.equal(isFormattedMarkdownDrop(sized('text/markdown', MARKDOWN_RENDER_MAX_BYTES)), true);
  // services/gateway/CHANGELOG.md, 556,005 bytes, the size that regressed in review.
  assert.equal(isFormattedMarkdownDrop(sized('text/markdown', 556_005)), false);
  assert.equal(isFormattedMarkdownDrop(sized('text/html', 10)), false);
});

test('loader decodes the read markdown and ignores a repeat load of the same key', async () => {
  const { pending, read } = controlledReads();
  let changes = 0;
  const loader = new DropMarkdownLoader(read, () => changes++);
  loader.load(request('a'));
  loader.load(request('a'));
  assert.equal(pending.length, 1);
  assert.deepEqual(loader.state, { status: 'loading', key: 'a' });
  pending[0].resolve('# Title\n\n- é item');
  await settle();
  assert.deepEqual(loader.state, { status: 'ready', key: 'a', text: '# Title\n\n- é item' });
  assert.equal(changes, 2);
});

test('a newer drop aborts the older read and a late older result never overwrites it', async () => {
  const { pending, read } = controlledReads();
  const loader = new DropMarkdownLoader(read, () => undefined);
  loader.load(request('old'));
  loader.load(request('new'));
  assert.equal(pending[0].signal.aborted, true);
  assert.equal(pending[1].signal.aborted, false);
  pending[1].resolve('new text');
  await settle();
  pending[0].resolve('stale text');
  await settle();
  assert.deepEqual(loader.state, { status: 'ready', key: 'new', text: 'new text' });
});

test('a stale rejection is dropped; reset aborts the read and returns to idle', async () => {
  const { pending, read } = controlledReads();
  const loader = new DropMarkdownLoader(read, () => undefined);
  loader.load(request('old'));
  loader.load(request('new'));
  pending[0].reject(new Error('aborted'));
  await settle();
  assert.deepEqual(loader.state, { status: 'loading', key: 'new' });
  loader.reset();
  assert.equal(pending[1].signal.aborted, true);
  pending[1].resolve('late');
  await settle();
  assert.deepEqual(loader.state, { status: 'idle' });
});

test('an error shows its message and retry reads the same drop again', async () => {
  const { pending, read } = controlledReads();
  const loader = new DropMarkdownLoader(read, () => undefined);
  loader.retry();
  assert.equal(pending.length, 0, 'retry without an error does nothing');
  loader.load(request('a'));
  pending[0].reject(new Error('File unavailable (503).'));
  await settle();
  assert.deepEqual(loader.state, { status: 'error', key: 'a', message: 'File unavailable (503).' });
  loader.retry();
  assert.equal(pending.length, 2);
  assert.equal(pending[1].url, '/api/drops/a/content');
  assert.deepEqual(loader.state, { status: 'loading', key: 'a' });
  pending[1].resolve('ok');
  await settle();
  assert.deepEqual(loader.state, { status: 'ready', key: 'a', text: 'ok' });
});
