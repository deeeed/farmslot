import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  DROP_ARTIFACT_MAX_BYTES,
  DROP_COMPARE_MAX_EDITS,
  DROP_COMPARE_MAX_REVISION_LINES,
  DROP_PREVIOUS_MAX_BYTES,
  type DropItem,
  type Principal,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';

import {
  dropCompare,
  dropDelete,
  dropList,
  dropPush,
  findDropByIdOrSlug,
  readDropArtifactBytes,
  reloadClipsForTests,
  setClipsDirForTests,
} from './clip.js';
import { capPreviousRevisions } from './clip-revisions.js';

const lane: Principal = {
  id: 'farm-automation',
  subject: { type: 'service', displayName: 'farm-automation' },
  roles: [],
};

function store(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'farmslot-drop-revisions-'));
  setClipsDirForTests(dir);
  t.after(() => {
    setClipsDirForTests(undefined);
    rmSync(dir, { recursive: true, force: true });
  });
  return path.join(dir, 'blobs');
}

function push(content: string | Buffer, slug = 'board', contentType = 'text/html'): DropItem {
  const contentBase64 = Buffer.from(content).toString('base64');
  return dropPush(lane, { slug, artifact: { contentBase64, contentType } }).drop;
}

const pair = (drop: DropItem) => ({
  id: drop.id,
  baseSha256: drop.previous?.sha256 ?? '0'.repeat(64),
  headSha256: drop.artifact?.sha256 ?? '0'.repeat(64),
});

const fails = (code: string) => (error: unknown) =>
  error instanceof GatewayMethodError && error.code === code;

const blobOf = (blobs: string, drop: DropItem, sha256: string) =>
  path.join(blobs, `${drop.id}.${sha256}.html`);

test('A, A, B compares A with B, also after a restart', async (t) => {
  const blobs = store(t);
  const first = push('<h1>A</h1>\n<p>same</p>\n');
  assert.equal(first.previous, undefined);
  reloadClipsForTests();
  assert.equal(push('<h1>A</h1>\n<p>same</p>\n').previous, undefined, 'A again is no revision');
  reloadClipsForTests();
  push('<h1>B</h1>\n<p>same</p>\n');
  reloadClipsForTests();

  const drop = findDropByIdOrSlug('board')!;
  assert.equal(drop.previous?.sha256, first.artifact?.sha256);
  const result = await dropCompare(pair(drop));
  assert.equal(result.base.sha256, first.artifact?.sha256);
  assert.equal(result.head.sha256, drop.artifact?.sha256);
  assert.deepEqual(result.status === 'compared' && result.hunks, [
    {
      baseStart: 1,
      baseLines: 2,
      headStart: 1,
      headLines: 2,
      lines: [
        { kind: 'remove', text: '<h1>A</h1>' },
        { kind: 'add', text: '<h1>B</h1>' },
        { kind: 'context', text: '<p>same</p>' },
      ],
    },
  ]);

  // B again keeps A; C replaces it, and A leaves the disk.
  assert.equal(push('<h1>B</h1>\n<p>same</p>\n').previous?.sha256, first.artifact?.sha256);
  const third = push('<h1>C</h1>\n');
  assert.equal(third.previous?.sha256, drop.artifact?.sha256);
  assert.equal(existsSync(blobOf(blobs, drop, first.artifact!.sha256)), false);
  assert.equal(readdirSync(blobs).length, 2);
});

test('only slugged HTML and Markdown keeps a revision, and a type change purges it', (t) => {
  const blobs = store(t);
  for (const contentType of ['text/html', 'text/markdown']) {
    const slug = contentType.slice(5);
    push('A', slug, contentType);
    assert.equal(push('B', slug, contentType).previous?.contentType, contentType);
  }
  push('<svg>1</svg>', 'shape', 'image/svg+xml');
  assert.equal(push('<svg>2</svg>', 'shape', 'image/svg+xml').previous, undefined);
  assert.equal(readdirSync(blobs).length, 5);

  // HTML to Markdown, and Markdown to plain text: neither old version may be compared or kept.
  assert.equal(push('C', 'html', 'text/markdown').previous, undefined);
  const text = dropPush(lane, { slug: 'markdown', text: 'now text' }).drop;
  assert.equal(text.previous, undefined);
  assert.equal(readdirSync(blobs).length, 2);
});

test('previous revisions stay within 64 MiB for the farm; the oldest push loses its own', (t) => {
  const blobs = store(t);
  const slugs = Array.from({ length: 13 }, (_, index) => `big-${index}`);
  const body = (slug: string, revision: string) => {
    const bytes = Buffer.alloc(DROP_ARTIFACT_MAX_BYTES, 0x41);
    bytes.write(`${slug} ${revision}`);
    return bytes;
  };
  for (const slug of slugs) {
    push(body(slug, 'A'), slug);
    push('B', slug);
  }
  const kept = dropList().drops.filter((drop) => drop.previous);
  const bytes = kept.reduce((total, drop) => total + drop.previous!.byteLength, 0);
  assert.equal(kept.length, 12);
  assert.ok(
    bytes <= DROP_PREVIOUS_MAX_BYTES && bytes + DROP_ARTIFACT_MAX_BYTES > DROP_PREVIOUS_MAX_BYTES,
  );
  assert.equal(findDropByIdOrSlug('big-0')?.previous, undefined);
  assert.equal(readdirSync(blobs).length, slugs.length + kept.length, 'evicted bytes are deleted');
});

test('the cap keeps the most recently pushed revisions', () => {
  const drop = (id: string, byteLength: number): DropItem => ({
    id,
    kind: 'artifact',
    text: id,
    principalId: 'lane',
    createdAt: '',
    previous: { contentType: 'text/html', byteLength, sha256: id, pushedAt: '' },
  });
  const capped = capPreviousRevisions([drop('new', 6), drop('mid', 4), drop('old', 1)], 10);
  assert.deepEqual(
    capped.map((entry) => entry.previous?.sha256),
    ['new', 'mid', undefined],
  );
});

test('drop.compare needs the indexed pair and bytes that match their SHA-256', async (t) => {
  const blobs = store(t);
  const first = push('A');
  await assert.rejects(dropCompare(pair(first)), fails('DROP_REVISION_STALE'));
  const drop = push('B');
  const ask = pair(drop);
  await assert.rejects(dropCompare({ ...ask, id: 'board' }), fails('INVALID_PARAMS'));
  await assert.rejects(dropCompare({ ...ask, baseSha256: '../x' }), fails('INVALID_PARAMS'));
  await assert.rejects(dropCompare(undefined), fails('INVALID_PARAMS'));
  await assert.rejects(
    dropCompare({ ...ask, id: '00000000-0000-4000-8000-000000000000' }),
    fails('NOT_FOUND'),
  );
  // Swapped, or a revision that has moved on: both are real digests, neither is the pair.
  const swapped = { ...ask, baseSha256: ask.headSha256, headSha256: ask.baseSha256 };
  await assert.rejects(dropCompare(swapped), fails('DROP_REVISION_STALE'));
  push('C');
  await assert.rejects(dropCompare(ask), fails('DROP_REVISION_STALE'));

  const current = findDropByIdOrSlug('board')!;
  assert.equal((await dropCompare(pair(current))).status, 'compared');
  for (const sha256 of [current.previous!.sha256, current.artifact!.sha256]) {
    const file = blobOf(blobs, current, sha256);
    renameSync(file, `${file}.saved`);
    await assert.rejects(dropCompare(pair(current)), fails('NOT_FOUND'));
    writeFileSync(file, 'tampered');
    await assert.rejects(dropCompare(pair(current)), fails('DROP_REVISION_CORRUPT'));
    renameSync(`${file}.saved`, file);
  }
  assert.equal((await dropCompare(pair(current))).status, 'compared');
});

test('a pair over any budget, or not UTF-8, returns metadata and no hunks', async (t) => {
  store(t);
  const lines = (count: number, text: string) =>
    Array.from({ length: count }, (_, index) => `${text}${index}`).join('\n');
  const cases = [
    ['revision-bytes', 'x'.repeat(1024 * 1024 + 1), 'y'],
    ['revision-lines', '\n'.repeat(DROP_COMPARE_MAX_REVISION_LINES), 'y'],
    ['edits', lines(DROP_COMPARE_MAX_EDITS, 'a'), lines(DROP_COMPARE_MAX_EDITS, 'b')],
    ['not-utf8', Buffer.from('caf\xe9', 'latin1'), Buffer.from('caf\xe8', 'latin1')],
    ['hunk-bytes', 'x'.repeat(200 * 1024), 'y'.repeat(200 * 1024)],
  ] as const;
  for (const [reason, before, after] of cases) {
    push(before, reason);
    const drop = push(after, reason);
    const result = await dropCompare(pair(drop));
    assert.equal(result.status === 'metadata-only' && result.reason, reason);
    assert.equal('hunks' in result, false);
    assert.deepEqual(result.base, drop.previous);
  }
});

test('a load renames older slugged blobs and strips a malformed revision without deleting it', async (t) => {
  const blobs = store(t);
  const drop = push('stored before revisions');
  const named = blobOf(blobs, drop, drop.artifact!.sha256);
  renameSync(named, path.join(blobs, `${drop.id}.html`));
  reloadClipsForTests();
  assert.deepEqual(readdirSync(blobs), [path.basename(named)]);
  const loaded = findDropByIdOrSlug('board')!;
  assert.equal((await readDropArtifactBytes(loaded))?.toString(), 'stored before revisions');
  const updated = push('after the upgrade');
  assert.equal((await dropCompare(pair(updated))).status, 'compared');

  const index = path.join(path.dirname(blobs), 'index.json');
  const malformed = { ...updated, previous: { ...updated.previous, sha256: '../../escape' } };
  writeFileSync(index, JSON.stringify({ version: 1, clips: [malformed] }));
  reloadClipsForTests();
  const kept = findDropByIdOrSlug('board');
  assert.equal(kept?.id, drop.id);
  assert.equal(kept?.previous, undefined);
  assert.equal(readdirSync(blobs).length, 2, 'the revision it named is still on disk');
});

test('a damaged index never costs stored bytes, also after the next push and restart', (t) => {
  const blobs = store(t);
  push('A');
  const drop = push('B');
  const stored = readdirSync(blobs);
  assert.equal(stored.length, 2);
  const index = path.join(path.dirname(blobs), 'index.json');
  const { previous, ...single } = drop;
  const artifact = { ...drop.artifact, sha256: 'bad' };
  // Well formed, but from before B: nothing says it is out of date, and B must survive it.
  writeFileSync(
    index,
    JSON.stringify({ clips: [{ ...single, artifact: { ...drop.artifact, ...previous } }] }),
  );
  reloadClipsForTests();
  assert.deepEqual(readdirSync(blobs), stored);

  const damaged = [
    '{',
    'null',
    '{"version":1}',
    JSON.stringify({ clips: [{ ...drop, principalId: undefined }] }),
    JSON.stringify({ clips: [{ ...drop, previous: { ...previous, pushedAt: 1 } }] }),
    JSON.stringify({ clips: [{ ...single, artifact }] }),
    JSON.stringify({ clips: [{ ...single, artifact: { ...artifact, sha256: 'c'.repeat(64) } }] }),
    JSON.stringify({ clips: [{ ...single, slug: undefined }] }),
  ];
  for (const [round, text] of damaged.entries()) {
    writeFileSync(index, text);
    reloadClipsForTests();
    push('other', `other-${round}`);
    reloadClipsForTests();
    const left = new Set(readdirSync(blobs));
    assert.ok(
      stored.every((name) => left.has(name)),
      text,
    );
  }
});

test('a push after a partial load leaves the unread entries in a copy of the index', (t) => {
  const dir = path.dirname(store(t));
  const lost = push('A', 'lost');
  push('B', 'kept');
  const index = path.join(dir, 'index.json');
  const text = readFileSync(index, 'utf8').replace(
    '"principalId": "farm-automation"',
    '"principalId": 7',
  );
  const copies = () => readdirSync(dir).filter((name) => name.startsWith('index.damaged-'));
  writeFileSync(index, text);
  reloadClipsForTests();
  reloadClipsForTests();
  assert.equal(dropList().drops.length, 1);
  push('C', 'later');
  assert.equal(copies().length, 1, 'the same damage is copied once');
  assert.equal(readFileSync(path.join(dir, copies()[0]!), 'utf8'), text);
  assert.ok(text.includes(lost.id));
  reloadClipsForTests();
  assert.equal(copies().length, 1, 'a readable index is not copied');
});

test('an index of another version or with bytes that are not UTF-8 is copied byte for byte', (t) => {
  const dir = path.dirname(store(t));
  push('A');
  const index = path.join(dir, 'index.json');
  const current = readFileSync(index);
  const at = current.indexOf('farm-automation');
  const cases = [
    Buffer.from(current.toString('utf8').replace('"version": 1', '"version": 2, "extra": "kept"')),
    Buffer.concat([current.subarray(0, at), Buffer.from([0xff]), current.subarray(at)]),
  ];
  for (const [round, bytes] of cases.entries()) {
    writeFileSync(index, bytes);
    reloadClipsForTests();
    push('B', `later-${round}`);
    const copies = readdirSync(dir).filter((name) => name.startsWith('index.damaged-'));
    assert.equal(copies.length, round + 1);
    assert.ok(copies.some((name) => readFileSync(path.join(dir, name)).equals(bytes)));
  }
});

test('drop.delete removes the current and previous files of that drop only', (t) => {
  const blobs = store(t);
  push('A', 'gone');
  push('B', 'gone');
  const kept = push('C', 'kept');
  assert.equal(readdirSync(blobs).length, 3);
  dropDelete({ idOrSlug: 'gone' });
  assert.deepEqual(readdirSync(blobs), [`${kept.id}.${kept.artifact!.sha256}.html`]);
});
