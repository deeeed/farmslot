import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  type DropItem,
  type DropNote,
  dropNotesStorageKey,
  isStaleDropNote,
  type NativeSessionSummary,
} from '@farmslot/protocol';

import type { BrowserStorageLike } from '../../utils/storage.js';

import {
  dropAnnotationSubject,
  dropNotesSendParams,
  dropNoteTargets,
  loadDropNotes,
  regionFromGesture,
  saveDropNotes,
} from './drop-annotations-model.js';

const V1 = 'a'.repeat(64);
const V2 = 'b'.repeat(64);

function note(overrides: Partial<DropNote>): DropNote {
  return {
    id: 'n1',
    dropKey: 'farm-board',
    targetKind: 'markdown',
    text: 'Tighten this.',
    createdAt: '2026-12-20T10:00:00.000Z',
    sha256: V1,
    ...overrides,
  };
}

function memoryStorage(): BrowserStorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

type SessionRow = Pick<
  NativeSessionSummary,
  'id' | 'name' | 'runner' | 'executionNodeId' | 'state'
>;
const sessions: SessionRow[] = [
  { id: 'sess-lead-0001', name: 'lead', runner: 'claude', executionNodeId: 'local', state: 'idle' },
  {
    id: 'sess-lane-0002',
    name: 'lane-115',
    runner: 'codex',
    executionNodeId: 'macwork',
    state: 'running',
  },
  {
    id: 'sess-gone-0003',
    name: 'old-lane',
    runner: 'claude',
    executionNodeId: 'local',
    state: 'closed',
  },
];

test('a click is a pin; a drag in box mode is a box in any corner order, clamped to the layer', () => {
  const size = { width: 400, height: 200 };
  assert.deepEqual(regionFromGesture({ x: 100, y: 50 }, { x: 102, y: 51 }, size, 'box'), {
    xPct: 25,
    yPct: 25,
  });
  assert.deepEqual(regionFromGesture({ x: 300, y: 150 }, { x: 100, y: 50 }, size, 'box'), {
    xPct: 25,
    yPct: 25,
    wPct: 50,
    hPct: 50,
  });
  assert.deepEqual(regionFromGesture({ x: 380, y: 10 }, { x: 900, y: -40 }, size, 'box'), {
    xPct: 95,
    yPct: 0,
    wPct: 5,
    hPct: 5,
  });
  assert.deepEqual(regionFromGesture({ x: 40, y: 20 }, { x: 300, y: 150 }, size, 'pin'), {
    xPct: 10,
    yPct: 10,
  });
});

test('drafts are saved per workspace and drop, keep their version, and a republished drop marks them stale', () => {
  const storage = memoryStorage();
  const key = dropNotesStorageKey('gw|alice', 'drop-1');
  saveDropNotes(storage, key, [note({})]);
  assert.ok(storage.data.has(key));
  assert.deepEqual(loadDropNotes(storage, dropNotesStorageKey('gw|bob', 'drop-1')), []);
  const [loaded] = loadDropNotes(storage, key);
  assert.equal(loaded.sha256, V1);
  assert.equal(isStaleDropNote(loaded, V1), false);
  assert.equal(isStaleDropNote(loaded, V2), true);
  assert.deepEqual(loadDropNotes(storage, dropNotesStorageKey('gw|alice', 'drop-2')), []);
  saveDropNotes(storage, key, []);
  assert.equal(storage.data.size, 0);
});

test('unreadable or foreign drafts load as no notes', () => {
  const storage = memoryStorage();
  const key = dropNotesStorageKey('gw|alice', 'd');
  storage.setItem(key, '{not json');
  assert.deepEqual(loadDropNotes(storage, key), []);
  storage.setItem(key, JSON.stringify([{ id: 'x' }, note({})]));
  assert.equal(loadDropNotes(storage, key).length, 1);
  assert.deepEqual(loadDropNotes(null, key), []);
});

test('the drop author (source = session name or id) is preferred over the chat beside it', () => {
  const beside = { sessionId: 'sess-lead-0001', executionNodeId: 'local' };
  const byName = dropNoteTargets(sessions, 'lane-115', beside);
  assert.equal(byName.preferred, 'macwork/sess-lane-0002');
  assert.deepEqual(
    byName.options.map((option) => option.label),
    ['lead · sess-lea', 'lane-115 · sess-lan'],
  );
  assert.equal(dropNoteTargets(sessions, 'sess-lead-0001').preferred, 'local/sess-lead-0001');
});

test('without a live author the chat beside the preview is the default, listed even if absent', () => {
  const beside = { sessionId: 'sess-new-9', executionNodeId: 'local' };
  const result = dropNoteTargets(sessions, 'old-lane', beside);
  assert.equal(result.preferred, 'local/sess-new-9');
  assert.equal(result.options[0].label, 'This chat · sess-new');
  assert.ok(!result.options.some((option) => option.sessionId === 'sess-gone-0003'));
  assert.equal(dropNoteTargets(sessions, undefined).preferred, undefined);
});

test('a closed chat beside the preview stays a target', () => {
  const beside = { sessionId: 'sess-gone-0003', executionNodeId: 'local' };
  const result = dropNoteTargets(sessions, undefined, beside);
  assert.equal(result.preferred, 'local/sess-gone-0003');
  assert.equal(result.options.filter((option) => option.sessionId === 'sess-gone-0003').length, 1);
});

test('send params queue the review: target, command id and text, no steer delivery', () => {
  const params = dropNotesSendParams(
    { sessionId: 'sess-lane-0002', executionNodeId: 'macwork' },
    'cmd-1',
    'Review notes',
  );
  assert.deepEqual(params, {
    sessionId: 'sess-lane-0002',
    executionNodeId: 'macwork',
    commandId: 'cmd-1',
    text: 'Review notes',
  });
  assert.equal('delivery' in params, false);
});

test('markdown takes text notes, images and shown frames take pins, text and blocked frames none', () => {
  const view = { title: 'T', frameBlocked: false, maxMarkdownBytes: 1000 };
  const artifact = (
    contentType: NonNullable<DropItem['artifact']>['contentType'],
    byteLength = 10,
  ) => ({
    contentType,
    byteLength,
    sha256: V1,
    path: '/x',
    fileName: 'f',
  });
  const drop = (extra: Partial<DropItem>): DropItem => ({
    id: 'd',
    kind: 'artifact',
    text: '',
    principalId: 'p',
    createdAt: '2026-12-20T10:00:00.000Z',
    ...extra,
  });
  const surface = (extra: Partial<DropItem>, blocked = false) =>
    dropAnnotationSubject(drop(extra), { ...view, frameBlocked: blocked })?.surface;
  assert.equal(surface({ artifact: artifact('text/markdown') }), 'markdown');
  assert.equal(surface({ artifact: artifact('text/markdown', 5000) }), 'overlay');
  assert.equal(surface({ artifact: artifact('image/png') }, true), 'overlay');
  assert.equal(surface({ artifact: artifact('text/html') }), 'overlay');
  assert.equal(surface({ artifact: artifact('text/html') }, true), undefined);
  assert.equal(surface({ kind: 'text', text: 'hi' }), undefined);
  // Only HTML has a static copy to inspect.
  const reviewable = (contentType: Parameters<typeof artifact>[0]) =>
    dropAnnotationSubject(drop({ artifact: artifact(contentType, 5000) }), view)?.reviewable;
  assert.deepEqual(
    (['text/html', 'image/svg+xml', 'text/markdown', 'image/png'] as const).map(reviewable),
    [true, false, false, false],
  );
});
