import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  DROP_ARTIFACT_MAX_BYTES,
  DROP_HISTORY_LIMIT,
  DROP_TEXT_MAX_BYTES,
  type Principal,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { resourceRevisions } from '../resources/revisions.js';

import {
  clearClipsForTests,
  dropDelete,
  dropList,
  dropPush,
  findDropByIdOrSlug,
  readDropArtifactBytes,
  reloadClipsForTests,
  setClipsDirForTests,
} from './clip.js';

const lane: Principal = {
  id: 'farm-automation',
  subject: { type: 'service', displayName: 'farm-automation' },
  roles: [],
};
const arthur: Principal = {
  id: 'arthur',
  subject: { type: 'person', displayName: 'Arthur' },
  roles: [],
};

function invalid(error: unknown): boolean {
  return error instanceof GatewayMethodError && error.code === 'INVALID_PARAMS';
}

test('keeps the newest 50 farm clips, newest first, with their source principal', (t) => {
  t.after(clearClipsForTests);
  for (let index = 0; index < DROP_HISTORY_LIMIT + 5; index++)
    dropPush(lane, { text: `clip ${index}`, label: `label ${index}`, source: 'lane-1' });
  dropPush(arthur, { text: 'from arthur' });

  const { drops: clips } = dropList();
  assert.equal(clips.length, DROP_HISTORY_LIMIT);
  assert.equal(clips[0]!.text, 'from arthur');
  assert.equal(clips[0]!.principalId, 'arthur');
  assert.equal(clips[1]!.text, `clip ${DROP_HISTORY_LIMIT + 4}`);
  assert.equal(clips[1]!.label, `label ${DROP_HISTORY_LIMIT + 4}`);
  assert.equal(clips[1]!.principalId, 'farm-automation');
  assert.equal(clips[1]!.source, 'lane-1');
  assert.equal(clips.at(-1)!.text, 'clip 6');
});

test('each push advances the farm clipboard key', (t) => {
  t.after(clearClipsForTests);
  const key = { family: 'clipboard', scope: 'farm' } as const;
  const before = resourceRevisions.revision(key);
  dropPush(lane, { text: 'hello' });
  assert.equal(resourceRevisions.revision(key), before + 1);
});

test('rejects empty, oversized, malformed, and public-visibility clips', (t) => {
  t.after(clearClipsForTests);
  assert.throws(() => dropPush(lane, { text: '  ' }), invalid);
  assert.throws(() => dropPush(lane, {}), invalid);
  assert.throws(() => dropPush(lane, { text: 'x'.repeat(DROP_TEXT_MAX_BYTES + 1) }), invalid);
  // Multi-byte text is measured in bytes, not characters.
  assert.throws(() => dropPush(lane, { text: 'é'.repeat(DROP_TEXT_MAX_BYTES / 2 + 1) }), invalid);
  assert.throws(() => dropPush(lane, { text: 'not a url', kind: 'link' }), invalid);
  assert.throws(() => dropPush(lane, { text: 'javascript:alert(1)', kind: 'link' }), invalid);
  assert.throws(() => dropPush(lane, { text: 'intent://scan/#Intent;end', kind: 'link' }), invalid);
  assert.throws(() => dropPush(lane, { text: 'x', kind: 'file' }), invalid);
  assert.throws(() => dropPush(lane, { text: 'x', label: 'l'.repeat(200) }), invalid);
  assert.throws(() => dropPush(lane, { text: 'x', visibility: 'public' }), invalid);
  assert.throws(() => dropPush(lane, { text: 'x', slug: '../escape' }), invalid);
  assert.throws(() => dropPush(lane, { text: 'x', slug: 'UpperCase' }), invalid);
  assert.throws(() => dropPush(lane, { text: 'x', sourceKind: 'bogus' }), invalid);
  assert.throws(() => dropPush(lane, { text: 'x', tags: ['bad tag'] }), invalid);
  assert.throws(
    () => dropPush(lane, { text: 'x', tags: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] }),
    invalid,
  );
  // Artifact validation failures.
  assert.throws(() => dropPush(lane, { kind: 'artifact' }), invalid);
  assert.throws(
    () =>
      dropPush(lane, {
        kind: 'artifact',
        artifact: {
          contentBase64: Buffer.from('hi').toString('base64'),
          contentType: 'text/javascript',
        },
      }),
    invalid,
  );
  assert.throws(
    () =>
      dropPush(lane, {
        kind: 'artifact',
        artifact: { contentBase64: '!!!not-base64!!!', contentType: 'text/html' },
      }),
    invalid,
  );
  assert.throws(
    () =>
      dropPush(lane, {
        kind: 'artifact',
        artifact: {
          contentBase64: Buffer.from('<h1>x</h1>').toString('base64'),
          contentType: 'text/html',
          fileName: '../evil.html',
        },
      }),
    invalid,
  );
  assert.throws(
    () =>
      dropPush(lane, {
        kind: 'artifact',
        artifact: {
          contentBase64: Buffer.alloc(DROP_ARTIFACT_MAX_BYTES + 1, 0x41).toString('base64'),
          contentType: 'text/html',
        },
      }),
    invalid,
  );
  // Fits before redaction (65,536 bytes) but its markers would store about 139 KB.
  const expanding = 'token=x '.repeat(DROP_TEXT_MAX_BYTES / 8);
  assert.equal(Buffer.byteLength(expanding), DROP_TEXT_MAX_BYTES);
  assert.throws(() => dropPush(lane, { text: expanding }), /after redaction/);
  assert.deepEqual(dropList().drops, []);
  assert.equal(
    dropPush(lane, { text: 'x'.repeat(DROP_TEXT_MAX_BYTES) }).drop.text.length,
    DROP_TEXT_MAX_BYTES,
  );
});

test('link clips keep one trimmed URL and text passes through log redaction', (t) => {
  t.after(clearClipsForTests);
  const link = dropPush(lane, {
    text: ' https://claude.ai/code/artifact/08f032a4 ',
    kind: 'link',
    label: 'Farm board',
  }).drop;
  assert.equal(link.kind, 'link');
  assert.equal(link.text, 'https://claude.ai/code/artifact/08f032a4');
  const deeplink = dropPush(lane, {
    text: ' farmslot-dev://view/#slot/macpro-audiolab-1?runId=r1 ',
    kind: 'link',
    label: 'Audiolab slot',
  }).drop;
  assert.equal(deeplink.kind, 'link');
  assert.equal(deeplink.text, 'farmslot-dev://view/#slot/macpro-audiolab-1?runId=r1');
  const text = dropPush(lane, { text: 'export GH_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123' }).drop;
  assert.equal(text.kind, 'text');
  assert.equal(text.text, 'export GH_TOKEN=[REDACTED_GITHUB_TOKEN]');
});

test('persists artifact clips on disk across reloads, updates slugs in place, and cleans up evicted blobs', async (t) => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'farmslot-clips-persist-'));
  setClipsDirForTests(tempDir);
  t.after(() => {
    setClipsDirForTests(undefined);
    rmSync(tempDir, { recursive: true, force: true });
  });

  const htmlV1 = '<!doctype html><html><body><h1>Board v1</h1></body></html>';
  const pushed = dropPush(lane, {
    label: 'Farm Board',
    source: 'lead',
    sourceKind: 'copilot',
    tags: ['Board', 'ops', 'board'],
    slug: 'farm-board',
    artifact: {
      contentBase64: Buffer.from(htmlV1, 'utf8').toString('base64'),
      contentType: 'text/html',
      fileName: 'board.html',
    },
  }).drop;

  assert.equal(pushed.kind, 'artifact');
  assert.equal(pushed.source, 'lead');
  assert.equal(pushed.sourceKind, 'copilot');
  assert.deepEqual(pushed.tags, ['board', 'ops']);
  assert.equal(pushed.slug, 'farm-board');
  assert.equal(pushed.visibility, 'farm');
  assert.equal(pushed.artifact?.contentType, 'text/html');
  assert.equal(pushed.artifact?.fileName, 'board.html');
  assert.equal(pushed.artifact?.byteLength, Buffer.byteLength(htmlV1, 'utf8'));
  assert.equal(pushed.artifact?.path, `/api/drops/${pushed.id}/content`);
  assert.equal('contentBase64' in (pushed.artifact as object), false);

  // Verify secure directory permissions (0700) on POSIX.
  assert.equal(statSync(tempDir).mode & 0o777, 0o700);
  const blobPath = path.join(tempDir, 'blobs', `${pushed.id}.${pushed.artifact!.sha256}.html`);
  assert.equal(existsSync(blobPath), true);
  assert.equal(statSync(blobPath).mode & 0o777, 0o600);

  // Simulate gateway restart by clearing in-memory cache and reloading from disk.
  reloadClipsForTests();
  const reloaded = findDropByIdOrSlug('farm-board');
  assert.ok(reloaded);
  assert.equal(reloaded.id, pushed.id);
  assert.equal((await readDropArtifactBytes(reloaded))?.toString('utf8'), htmlV1);

  // Update same slug in place with SVG content; id stays stable, old .html blob is cleaned up.
  const svgV2 = '<svg xmlns="http://www.w3.org/2000/svg"><text>v2</text></svg>';
  const updated = dropPush(lane, {
    label: 'Farm Board v2',
    source: 'lead',
    sourceKind: 'copilot',
    slug: 'farm-board',
    artifact: {
      contentBase64: Buffer.from(svgV2, 'utf8').toString('base64'),
      contentType: 'image/svg+xml',
      fileName: 'board.svg',
    },
  }).drop;
  assert.equal(updated.id, pushed.id);
  assert.equal(updated.createdAt, pushed.createdAt);
  assert.ok(updated.updatedAt);
  assert.equal(existsSync(blobPath), false);
  assert.equal(existsSync(path.join(tempDir, 'blobs', `${pushed.id}.svg`)), true);

  // Push an unslugged artifact that will be evicted when >50 clips are added, while slugged clip survives!
  const unslugged = dropPush(lane, {
    label: 'Ephemeral shot',
    artifact: {
      contentBase64: Buffer.from('<svg></svg>', 'utf8').toString('base64'),
      contentType: 'image/svg+xml',
    },
  }).drop;
  const unsluggedBlob = path.join(tempDir, 'blobs', `${unslugged.id}.svg`);
  assert.equal(existsSync(unsluggedBlob), true);

  for (let i = 0; i < DROP_HISTORY_LIMIT; i++) {
    dropPush(lane, { text: `filler ${i}` });
  }
  assert.equal(dropList().drops.length, DROP_HISTORY_LIMIT);
  assert.ok(findDropByIdOrSlug('farm-board'), 'slugged clip must survive rolling eviction');
  assert.equal(findDropByIdOrSlug(unslugged.id), undefined);
  assert.equal(existsSync(unsluggedBlob), false, 'evicted artifact blob must be deleted from disk');
});

test('a drop stored with a legacy /api/clips/ path reads back on /api/drops/ and one revision key', (t) => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'farmslot-drops-legacy-'));
  setClipsDirForTests(tempDir);
  t.after(() => {
    setClipsDirForTests(undefined);
    rmSync(tempDir, { recursive: true, force: true });
  });
  const key = { family: 'clipboard', scope: 'farm' } as const;
  const before = resourceRevisions.revision(key);
  const pushed = dropPush(lane, {
    slug: 'ops-board',
    artifact: {
      contentBase64: Buffer.from('<svg></svg>', 'utf8').toString('base64'),
      contentType: 'image/svg+xml',
    },
  });
  assert.deepEqual(Object.keys(pushed), ['drop']);
  assert.equal(resourceRevisions.revision(key), before + 1);

  // An index written while `/api/clips/` was served keeps that path on disk.
  const index = path.join(tempDir, 'index.json');
  const stored = readFileSync(index, 'utf8');
  writeFileSync(index, stored.replace('/api/drops/', '/api/clips/'));
  reloadClipsForTests();
  assert.equal(
    findDropByIdOrSlug('ops-board')?.artifact?.path,
    `/api/drops/${pushed.drop.id}/content`,
  );
  assert.equal(dropList().drops[0]?.artifact?.path, `/api/drops/${pushed.drop.id}/content`);
});

test('new unslugged artifact drops never self-evict or starve when history is full of slugged drops', (t) => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'farmslot-drops-slug-full-'));
  setClipsDirForTests(tempDir);
  t.after(() => {
    setClipsDirForTests(undefined);
    rmSync(tempDir, { recursive: true, force: true });
  });

  for (let i = 0; i < DROP_HISTORY_LIMIT; i++) {
    dropPush(lane, { slug: `slug-${i}`, text: `slugged ${i}` });
  }
  assert.equal(dropList().drops.length, DROP_HISTORY_LIMIT);

  const first = dropPush(lane, {
    label: 'Fresh report 1',
    artifact: {
      contentBase64: Buffer.from('<p>first</p>', 'utf8').toString('base64'),
      contentType: 'text/html',
      fileName: 'first.html',
    },
  }).drop;
  const second = dropPush(lane, {
    label: 'Fresh report 2',
    artifact: {
      contentBase64: Buffer.from('<p>second</p>', 'utf8').toString('base64'),
      contentType: 'text/html',
      fileName: 'second.html',
    },
  }).drop;

  const current = dropList().drops;
  assert.equal(current.length, DROP_HISTORY_LIMIT);
  assert.equal(current[0]?.id, second.id);
  assert.equal(current[1]?.id, first.id);
  assert.ok(findDropByIdOrSlug(first.id), 'first new unslugged drop must survive');
  assert.ok(findDropByIdOrSlug(second.id), 'second new unslugged drop must survive');
  assert.equal(existsSync(path.join(tempDir, 'blobs', `${first.id}.html`)), true);
  assert.equal(existsSync(path.join(tempDir, 'blobs', `${second.id}.html`)), true);
  assert.equal(findDropByIdOrSlug('slug-0'), undefined, 'oldest slugged drop must age out');
  assert.equal(findDropByIdOrSlug('slug-1'), undefined, 'second oldest slugged drop must age out');
  assert.ok(findDropByIdOrSlug('slug-2'), 'newer slugged drops remain');
});

test('a slug never takes a drop id, and an id wins over one stored before that rule', (t) => {
  t.after(clearClipsForTests);
  const first = dropPush(lane, { text: 'first' }).drop;
  assert.throws(() => dropPush(lane, { text: 'impostor', slug: first.id }), invalid);
  const impostor = Object.assign(dropPush(lane, { text: 'older' }).drop, { slug: first.id });
  assert.equal(dropDelete({ idOrSlug: first.id }).id, first.id);
  assert.deepEqual(
    dropList().drops.map((drop) => drop.id),
    [impostor.id],
  );
});

test('drop.delete removes one drop by id or slug, for good', (t) => {
  t.after(clearClipsForTests);
  const key = { family: 'clipboard', scope: 'farm' } as const;
  const kept = dropPush(lane, { text: 'kept' }).drop;
  const slugged = dropPush(lane, { text: 'board', slug: 'del-board' }).drop;
  const plain = dropPush(lane, { text: 'plain' }).drop;
  const before = resourceRevisions.revision(key);
  assert.deepEqual(dropDelete({ idOrSlug: 'del-board' }), {
    deleted: true,
    id: slugged.id,
    slug: 'del-board',
  });
  assert.deepEqual(dropDelete({ idOrSlug: plain.id }), { deleted: true, id: plain.id });
  assert.deepEqual(dropDelete({ idOrSlug: plain.id }), { deleted: false });
  assert.equal(resourceRevisions.revision(key), before + 2, 'a miss changes nothing');
  for (const params of [undefined, {}, { idOrSlug: 7 }, { idOrSlug: '../index' }])
    assert.throws(() => dropDelete(params), invalid);
  reloadClipsForTests();
  assert.deepEqual(
    dropList().drops.map((drop) => drop.id),
    [kept.id],
  );
});
