import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { DropItem, NativeSessionSummary } from '@farmslot/protocol';

import type { BrowserStorageLike } from '../../utils/storage.js';

import {
  clampPct,
  dropAnnotationSubject,
  type DropNote,
  dropNotesDelivery,
  dropNotesSendParams,
  dropNotesStorageKey,
  dropNoteTargets,
  formatDropNotesMessage,
  isStaleNote,
  loadDropNotes,
  noteLocation,
  noteQuote,
  notesLeftAfterSend,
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

test('percentages clamp to 0..100 with one decimal, and non-numbers become 0', () => {
  assert.deepEqual(
    [clampPct(-5), clampPct(42.345), clampPct(140), clampPct(Number.NaN)],
    [0, 42.3, 100, 0],
  );
});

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

test('quotes collapse whitespace and cap their length', () => {
  assert.equal(noteQuote('  two\n\n lines  '), 'two lines');
  const long = noteQuote('x'.repeat(400));
  assert.equal(long.length, 280);
  assert.ok(long.endsWith('…'));
});

test('a note says where it points: region, heading, or block', () => {
  assert.equal(
    noteLocation(note({ region: { xPct: 10, yPct: 20 } })),
    'Pin at 10% from left, 20% from top',
  );
  assert.equal(
    noteLocation(note({ region: { xPct: 10, yPct: 20, wPct: 30, hPct: 5 } })),
    'Box at 10% from left, 20% from top, 30% wide × 5% tall',
  );
  assert.equal(noteLocation(note({ heading: 'Risks', blockIndex: 4 })), 'Section "Risks"');
  assert.equal(noteLocation(note({ blockIndex: 2 })), 'Block 3');
});

test('the review message numbers each note with its quote, location and comment', () => {
  const message = formatDropNotesMessage({
    title: 'Farm Board',
    slug: 'farm-board',
    url: 'http://gw/drops/view/farm-board',
    version: V2,
    notes: [
      note({
        quote: 'Ship on   Friday',
        heading: 'Plan',
        blockIndex: 3,
        text: 'Too early.\nMonday?',
      }),
      note({
        id: 'n2',
        targetKind: 'overlay',
        region: { xPct: 5, yPct: 6 },
        text: 'Broken icon',
        sha256: V2,
      }),
    ],
  });
  assert.equal(
    message,
    [
      'Review notes on drop "Farm Board" (`/farm-board` · http://gw/drops/view/farm-board)',
      '',
      '_Pins and boxes are relative to the visible preview._',
      '',
      '1. Section "Plan" (earlier version)',
      '   > Ship on Friday',
      '   Too early.',
      '   Monday?',
      '2. Pin at 5% from left, 6% from top',
      '   Broken icon',
    ].join('\n'),
  );
});

test('drafts are saved per workspace and drop, keep their version, and a republished drop marks them stale', () => {
  const storage = memoryStorage();
  const key = dropNotesStorageKey('gw|alice', 'drop-1');
  saveDropNotes(storage, key, [note({})]);
  assert.ok(storage.data.has(key));
  assert.deepEqual(loadDropNotes(storage, dropNotesStorageKey('gw|bob', 'drop-1')), []);
  const [loaded] = loadDropNotes(storage, key);
  assert.equal(loaded.sha256, V1);
  assert.equal(isStaleNote(loaded, V1), false);
  assert.equal(isStaleNote(loaded, V2), true);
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

test('after a send, only notes sent unedited leave; new and edited ones stay', () => {
  const sent = new Map([
    ['n1', 'Tighten this.'],
    ['n2', 'Old text'],
  ]);
  const left = notesLeftAfterSend(
    [note({}), note({ id: 'n2', text: 'Edited meanwhile' }), note({ id: 'n3', text: 'Added' })],
    sent,
  );
  assert.deepEqual(
    left.map((entry) => entry.id),
    ['n2', 'n3'],
  );
});

test('a receipt clears notes only when the session took the message', () => {
  assert.equal(dropNotesDelivery({ state: 'pending' }), 'delivered');
  assert.equal(dropNotesDelivery({ state: 'accepted' }), 'delivered');
  assert.equal(dropNotesDelivery({ state: 'completed' }), 'delivered');
  assert.equal(dropNotesDelivery({ state: 'failed' }), 'refused');
  assert.equal(dropNotesDelivery({ state: 'unknown' }), 'unconfirmed');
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
});
