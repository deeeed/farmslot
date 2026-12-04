import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Clip } from '@farmslot/protocol';

import {
  clipBadgeLabel,
  deriveClipboardSources,
  filterClipboardItems,
  formatClipBytes,
  isImageArtifact,
} from './clipboard-panel-model.js';

const sampleClips: Clip[] = [
  {
    id: 'art-html',
    kind: 'artifact',
    label: 'Farm Board',
    text: 'Farm Board',
    principalId: 'bot',
    source: 'lead',
    sourceKind: 'copilot',
    tags: ['board', 'ops'],
    slug: 'farm-board',
    artifact: {
      contentType: 'text/html',
      fileName: 'board.html',
      byteLength: 4096,
      sha256: 'a'.repeat(64),
      path: '/api/clips/art-html/content',
    },
    createdAt: '2026-12-03T10:00:00.000Z',
  },
  {
    id: 'art-png',
    kind: 'artifact',
    label: 'Screenshot',
    text: 'Screenshot',
    principalId: 'bot',
    source: 'sparks',
    sourceKind: 'tmux',
    tags: ['qa'],
    artifact: {
      contentType: 'image/png',
      fileName: 'shot.png',
      byteLength: 1024 * 1024,
      sha256: 'b'.repeat(64),
      path: '/api/clips/art-png/content',
    },
    createdAt: '2026-12-03T09:00:00.000Z',
  },
  {
    id: 'link-1',
    kind: 'link',
    label: 'Release PR',
    text: 'https://github.com/deeeed/farmslot/pull/10',
    principalId: 'bot',
    source: 'lead',
    createdAt: '2026-12-03T08:00:00.000Z',
  },
  {
    id: 'text-1',
    kind: 'text',
    label: 'Standup',
    text: 'All green on sparks',
    principalId: 'arthur',
    createdAt: '2026-12-03T07:00:00.000Z',
  },
];

test('deriveClipboardSources returns unique lane/source values in newest-first order', () => {
  assert.deepEqual(deriveClipboardSources(sampleClips), ['lead', 'sparks']);
});

test('filterClipboardItems filters by kind, source, and search across tags/slug/filenames', () => {
  assert.deepEqual(
    filterClipboardItems(sampleClips, { kind: 'artifact', source: '', search: '' }).map(
      (c) => c.id,
    ),
    ['art-html', 'art-png'],
  );
  assert.deepEqual(
    filterClipboardItems(sampleClips, { kind: 'all', source: 'lead', search: '' }).map((c) => c.id),
    ['art-html', 'link-1'],
  );
  assert.deepEqual(
    filterClipboardItems(sampleClips, { kind: 'all', source: '', search: 'qa' }).map((c) => c.id),
    ['art-png'],
  );
  assert.deepEqual(
    filterClipboardItems(sampleClips, { kind: 'all', source: '', search: 'farm-board' }).map(
      (c) => c.id,
    ),
    ['art-html'],
  );
});

test('clipBadgeLabel, formatClipBytes, and isImageArtifact classify clip metadata', () => {
  assert.equal(clipBadgeLabel(sampleClips[0]!), 'HTML');
  assert.equal(clipBadgeLabel(sampleClips[1]!), 'IMG');
  assert.equal(clipBadgeLabel(sampleClips[2]!), 'LINK');
  assert.equal(clipBadgeLabel(sampleClips[3]!), 'TEXT');

  assert.equal(isImageArtifact(sampleClips[0]!), false);
  assert.equal(isImageArtifact(sampleClips[1]!), true);

  assert.equal(formatClipBytes(512), '512 B');
  assert.equal(formatClipBytes(4096), '4.0 KB');
  assert.equal(formatClipBytes(1024 * 1024), '1.00 MB');
});
