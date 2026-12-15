import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ReactiveController, ReactiveControllerHost } from 'lit';

import type { DropItem } from '@farmslot/protocol';

import {
  clipBadgeLabel,
  deriveClipboardSources,
  deriveDropSources,
  dropBadgeLabel,
  dropPreviewNotice,
  filterClipboardItems,
  filterDropItems,
  formatClipBytes,
  formatDropBytes,
  isBlockedDropFrameViolation,
  isImageArtifact,
  resolveDropShareViewerUrl,
} from './clipboard-panel-model.js';
import {
  dropsSearchFromHash,
  dropsSearchHash,
  DropsSearchUrlController,
  dropsSelectionFromHash,
  selectedDrop,
} from './clipboard-panel-url-state.js';

const sampleDrops: DropItem[] = [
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
      path: '/api/drops/art-html/content',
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

test('deriveDropSources returns unique lane/source values in newest-first order', () => {
  assert.equal(deriveDropSources, deriveClipboardSources);
  assert.deepEqual(deriveDropSources(sampleDrops), ['lead', 'sparks']);
});

test('filterDropItems filters by kind, source, and search across tags/slug/filenames', () => {
  assert.equal(filterDropItems, filterClipboardItems);
  assert.deepEqual(
    filterDropItems(sampleDrops, { kind: 'artifact', source: '', search: '' }).map((c) => c.id),
    ['art-html', 'art-png'],
  );
  assert.deepEqual(
    filterDropItems(sampleDrops, { kind: 'all', source: 'lead', search: '' }).map((c) => c.id),
    ['art-html', 'link-1'],
  );
  assert.deepEqual(
    filterDropItems(sampleDrops, { kind: 'all', source: '', search: 'qa' }).map((c) => c.id),
    ['art-png'],
  );
  assert.deepEqual(
    filterDropItems(sampleDrops, { kind: 'all', source: '', search: 'farm-board' }).map(
      (c) => c.id,
    ),
    ['art-html'],
  );
});

test('dropBadgeLabel, formatDropBytes, and isImageArtifact classify drop metadata', () => {
  assert.equal(dropBadgeLabel, clipBadgeLabel);
  assert.equal(formatDropBytes, formatClipBytes);
  assert.equal(dropBadgeLabel(sampleDrops[0]!), 'HTML');
  assert.equal(dropBadgeLabel(sampleDrops[1]!), 'IMG');
  assert.equal(dropBadgeLabel(sampleDrops[2]!), 'LINK');
  assert.equal(dropBadgeLabel(sampleDrops[3]!), 'TEXT');

  assert.equal(isImageArtifact(sampleDrops[0]!), false);
  assert.equal(isImageArtifact(sampleDrops[1]!), true);

  assert.equal(formatDropBytes(512), '512 B');
  assert.equal(formatDropBytes(4096), '4.0 KB');
  assert.equal(formatDropBytes(1024 * 1024), '1.00 MB');
});

test('resolveDropShareViewerUrl strips grant tokens and respects gateway/path namespace', () => {
  assert.equal(
    resolveDropShareViewerUrl(
      'https://gw.example',
      sampleDrops[0]!,
      'https://gw.example/drops/farm-board?_fs_drop=secret',
    ),
    'https://gw.example/drops/farm-board',
  );
  assert.equal(
    resolveDropShareViewerUrl(
      'https://gw.example',
      sampleDrops[1]!,
      'https://gw.example/clips/art-png?_fs_clip=secret',
    ),
    'https://gw.example/clips/art-png',
  );
  // Without a grant yet, match artifact.path namespace so older gateways never 404.
  assert.equal(
    resolveDropShareViewerUrl('https://gw.example', sampleDrops[0]!),
    'https://gw.example/drops/farm-board',
  );
  assert.equal(
    resolveDropShareViewerUrl('https://gw.example', sampleDrops[1]!),
    'https://gw.example/clips/art-png',
  );
});

test('isBlockedDropFrameViolation matches frame-src CSP blocks on the active drop content origin', () => {
  assert.equal(
    isBlockedDropFrameViolation(
      'frame-src',
      'https://macpro.tail.ts.net',
      'https://macpro.tail.ts.net/api/drops/art-html/content?_fs_drop=tok',
      'http://127.0.0.1:49152/cc/#drops',
    ),
    true,
  );
  assert.equal(
    isBlockedDropFrameViolation(
      'script-src',
      'https://macpro.tail.ts.net',
      'https://macpro.tail.ts.net/api/drops/art-html/content?_fs_drop=tok',
      'http://127.0.0.1:49152/cc/#drops',
    ),
    false,
  );
  assert.equal(
    isBlockedDropFrameViolation(
      'frame-src',
      'https://other.example',
      'https://macpro.tail.ts.net/api/drops/art-html/content?_fs_drop=tok',
      'http://127.0.0.1:49152/cc/#drops',
    ),
    false,
  );
});

test('drops URL search helpers round-trip q on #drops/#clipboard and preserve sibling params', () => {
  assert.equal(dropsSearchFromHash('#drops?q=board&projects=demo'), 'board');
  assert.equal(dropsSearchFromHash('#clipboard?q=shot'), 'shot');
  assert.equal(dropsSearchFromHash('#fleet?q=board'), '');

  assert.equal(
    dropsSearchHash('report', '#drops?projects=demo&machines=m1'),
    '#drops?projects=demo&machines=m1&q=report',
  );
  assert.equal(dropsSearchHash('   ', '#drops?projects=demo&q=report'), '#drops?projects=demo');
  assert.equal(dropsSearchHash('report', '#runs?projects=demo'), null);
});

test('DropsSearchUrlController restores from hash and writes via replaceState', (t) => {
  const saved = new Map(
    ['location', 'history'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  const loc = { hash: '#drops?q=initial&projects=demo' };
  const modes: string[] = [];
  Object.defineProperty(globalThis, 'location', { configurable: true, value: loc });
  Object.defineProperty(globalThis, 'history', {
    configurable: true,
    value: {
      replaceState(_data: unknown, _title: string, nextHash: string) {
        modes.push('replace');
        loc.hash = nextHash;
      },
      pushState(_data: unknown, _title: string, nextHash: string) {
        modes.push('push');
        loc.hash = nextHash;
      },
    },
  });
  t.after(() => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });

  const controllers = new Set<ReactiveController>();
  const host: ReactiveControllerHost = {
    addController(controller) {
      controllers.add(controller);
    },
    removeController(controller) {
      controllers.delete(controller);
    },
    requestUpdate() {},
    updateComplete: Promise.resolve(true),
  };
  let observed = '';
  const controller = new DropsSearchUrlController(
    host,
    (value) => {
      observed = value;
    },
    0,
  );
  controller.hostConnected();
  assert.equal(observed, 'initial');

  controller.sync('board');
  assert.equal(loc.hash, '#drops?q=board&projects=demo');
  assert.deepEqual(modes, ['replace']);

  controller.sync('');
  assert.equal(loc.hash, '#drops?projects=demo');
  assert.deepEqual(modes, ['replace', 'replace']);

  controller.hostDisconnected();
});

test('a pinned drop selects by slug or ID and never falls through to the newest drop', () => {
  assert.equal(dropsSelectionFromHash('#drops?drop=farm-board'), 'farm-board');
  assert.equal(dropsSelectionFromHash('#runs?drop=ignored'), '');
  assert.equal(selectedDrop(sampleDrops, 'farm-board')?.id, 'art-html');
  assert.equal(selectedDrop(sampleDrops, 'art-png')?.id, 'art-png');
  assert.equal(selectedDrop(sampleDrops, 'expired'), undefined);
});

test('a pinned drop distinguishes pending, failed and complete list reads', () => {
  assert.equal(dropPreviewNotice({ status: 'loading' }, true), 'Loading drops…');
  assert.equal(
    dropPreviewNotice(
      { status: 'error', error: { code: 'OFFLINE', message: 'Read failed' } },
      true,
    ),
    'Read failed',
  );
  assert.equal(
    dropPreviewNotice({ status: 'ready', data: { clips: [] } }, true),
    'The selected drop is unavailable.',
  );
  assert.equal(dropPreviewNotice({ status: 'ready', data: { clips: [] } }, false), undefined);
});

test('a failed refresh keeps the selected drop preview when cached data exists', () => {
  const error = { code: 'OFFLINE', message: 'Refresh failed' };
  const data = { clips: sampleDrops };
  assert.equal(dropPreviewNotice({ status: 'stale', data, error }, false), undefined);
  assert.equal(
    dropPreviewNotice({ status: 'error', data: undefined, error }, false),
    error.message,
  );
});
