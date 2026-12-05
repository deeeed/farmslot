import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  CLIP_ARTIFACT_MAX_BYTES,
  CLIP_HISTORY_LIMIT,
  CLIP_TEXT_MAX_BYTES,
  type Principal,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { resourceRevisions } from '../resources/revisions.js';

import {
  clearClipsForTests,
  clipList,
  clipPush,
  dropList,
  dropPush,
  findClipByIdOrSlug,
  findDropByIdOrSlug,
  readClipArtifactBytes,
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
  for (let index = 0; index < CLIP_HISTORY_LIMIT + 5; index++)
    clipPush(lane, { text: `clip ${index}`, label: `label ${index}`, source: 'lane-1' });
  clipPush(arthur, { text: 'from arthur' });

  const { clips } = clipList();
  assert.equal(clips.length, CLIP_HISTORY_LIMIT);
  assert.equal(clips[0]!.text, 'from arthur');
  assert.equal(clips[0]!.principalId, 'arthur');
  assert.equal(clips[1]!.text, `clip ${CLIP_HISTORY_LIMIT + 4}`);
  assert.equal(clips[1]!.label, `label ${CLIP_HISTORY_LIMIT + 4}`);
  assert.equal(clips[1]!.principalId, 'farm-automation');
  assert.equal(clips[1]!.source, 'lane-1');
  assert.equal(clips.at(-1)!.text, 'clip 6');
});

test('each push advances the farm clipboard key', (t) => {
  t.after(clearClipsForTests);
  const key = { family: 'clipboard', scope: 'farm' } as const;
  const before = resourceRevisions.revision(key);
  clipPush(lane, { text: 'hello' });
  assert.equal(resourceRevisions.revision(key), before + 1);
});

test('rejects empty, oversized, malformed, and public-visibility clips', (t) => {
  t.after(clearClipsForTests);
  assert.throws(() => clipPush(lane, { text: '  ' }), invalid);
  assert.throws(() => clipPush(lane, {}), invalid);
  assert.throws(() => clipPush(lane, { text: 'x'.repeat(CLIP_TEXT_MAX_BYTES + 1) }), invalid);
  // Multi-byte text is measured in bytes, not characters.
  assert.throws(() => clipPush(lane, { text: 'é'.repeat(CLIP_TEXT_MAX_BYTES / 2 + 1) }), invalid);
  assert.throws(() => clipPush(lane, { text: 'not a url', kind: 'link' }), invalid);
  assert.throws(() => clipPush(lane, { text: 'javascript:alert(1)', kind: 'link' }), invalid);
  assert.throws(() => clipPush(lane, { text: 'intent://scan/#Intent;end', kind: 'link' }), invalid);
  assert.throws(() => clipPush(lane, { text: 'x', kind: 'file' }), invalid);
  assert.throws(() => clipPush(lane, { text: 'x', label: 'l'.repeat(200) }), invalid);
  assert.throws(() => clipPush(lane, { text: 'x', visibility: 'public' }), invalid);
  assert.throws(() => clipPush(lane, { text: 'x', slug: '../escape' }), invalid);
  assert.throws(() => clipPush(lane, { text: 'x', slug: 'UpperCase' }), invalid);
  assert.throws(() => clipPush(lane, { text: 'x', sourceKind: 'bogus' }), invalid);
  assert.throws(() => clipPush(lane, { text: 'x', tags: ['bad tag'] }), invalid);
  assert.throws(
    () => clipPush(lane, { text: 'x', tags: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] }),
    invalid,
  );
  // Artifact validation failures.
  assert.throws(() => clipPush(lane, { kind: 'artifact' }), invalid);
  assert.throws(
    () =>
      clipPush(lane, {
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
      clipPush(lane, {
        kind: 'artifact',
        artifact: { contentBase64: '!!!not-base64!!!', contentType: 'text/html' },
      }),
    invalid,
  );
  assert.throws(
    () =>
      clipPush(lane, {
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
      clipPush(lane, {
        kind: 'artifact',
        artifact: {
          contentBase64: Buffer.alloc(CLIP_ARTIFACT_MAX_BYTES + 1, 0x41).toString('base64'),
          contentType: 'text/html',
        },
      }),
    invalid,
  );
  // Fits before redaction (65,536 bytes) but its markers would store about 139 KB.
  const expanding = 'token=x '.repeat(CLIP_TEXT_MAX_BYTES / 8);
  assert.equal(Buffer.byteLength(expanding), CLIP_TEXT_MAX_BYTES);
  assert.throws(() => clipPush(lane, { text: expanding }), /after redaction/);
  assert.deepEqual(clipList().clips, []);
  assert.equal(
    clipPush(lane, { text: 'x'.repeat(CLIP_TEXT_MAX_BYTES) }).clip.text.length,
    CLIP_TEXT_MAX_BYTES,
  );
});

test('link clips keep one trimmed URL and text passes through log redaction', (t) => {
  t.after(clearClipsForTests);
  const link = clipPush(lane, {
    text: ' https://claude.ai/code/artifact/08f032a4 ',
    kind: 'link',
    label: 'Farm board',
  }).clip;
  assert.equal(link.kind, 'link');
  assert.equal(link.text, 'https://claude.ai/code/artifact/08f032a4');
  const deeplink = clipPush(lane, {
    text: ' farmslot-dev://view/#slot/macpro-audiolab-1?runId=r1 ',
    kind: 'link',
    label: 'Audiolab slot',
  }).clip;
  assert.equal(deeplink.kind, 'link');
  assert.equal(deeplink.text, 'farmslot-dev://view/#slot/macpro-audiolab-1?runId=r1');
  const text = clipPush(lane, { text: 'export GH_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123' }).clip;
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
  const pushed = clipPush(lane, {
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
  }).clip;

  assert.equal(pushed.kind, 'artifact');
  assert.equal(pushed.source, 'lead');
  assert.equal(pushed.sourceKind, 'copilot');
  assert.deepEqual(pushed.tags, ['board', 'ops']);
  assert.equal(pushed.slug, 'farm-board');
  assert.equal(pushed.visibility, 'farm');
  assert.equal(pushed.artifact?.contentType, 'text/html');
  assert.equal(pushed.artifact?.fileName, 'board.html');
  assert.equal(pushed.artifact?.byteLength, Buffer.byteLength(htmlV1, 'utf8'));
  assert.equal(pushed.artifact?.path, `/api/clips/${pushed.id}/content`);
  assert.equal('contentBase64' in (pushed.artifact as object), false);

  // Verify secure directory permissions (0700) on POSIX.
  assert.equal(statSync(tempDir).mode & 0o777, 0o700);
  const blobPath = path.join(tempDir, 'blobs', `${pushed.id}.html`);
  assert.equal(existsSync(blobPath), true);
  assert.equal(statSync(blobPath).mode & 0o777, 0o600);

  // Simulate gateway restart by clearing in-memory cache and reloading from disk.
  reloadClipsForTests();
  const reloaded = findClipByIdOrSlug('farm-board');
  assert.ok(reloaded);
  assert.equal(reloaded.id, pushed.id);
  assert.equal((await readClipArtifactBytes(reloaded))?.toString('utf8'), htmlV1);

  // Update same slug in place with SVG content; id stays stable, old .html blob is cleaned up.
  const svgV2 = '<svg xmlns="http://www.w3.org/2000/svg"><text>v2</text></svg>';
  const updated = clipPush(lane, {
    label: 'Farm Board v2',
    source: 'lead',
    sourceKind: 'copilot',
    slug: 'farm-board',
    artifact: {
      contentBase64: Buffer.from(svgV2, 'utf8').toString('base64'),
      contentType: 'image/svg+xml',
      fileName: 'board.svg',
    },
  }).clip;
  assert.equal(updated.id, pushed.id);
  assert.equal(updated.createdAt, pushed.createdAt);
  assert.ok(updated.updatedAt);
  assert.equal(existsSync(blobPath), false);
  assert.equal(existsSync(path.join(tempDir, 'blobs', `${pushed.id}.svg`)), true);

  // Push an unslugged artifact that will be evicted when >50 clips are added, while slugged clip survives!
  const unslugged = clipPush(lane, {
    label: 'Ephemeral shot',
    artifact: {
      contentBase64: Buffer.from('<svg></svg>', 'utf8').toString('base64'),
      contentType: 'image/svg+xml',
    },
  }).clip;
  const unsluggedBlob = path.join(tempDir, 'blobs', `${unslugged.id}.svg`);
  assert.equal(existsSync(unsluggedBlob), true);

  for (let i = 0; i < CLIP_HISTORY_LIMIT; i++) {
    clipPush(lane, { text: `filler ${i}` });
  }
  assert.equal(clipList().clips.length, CLIP_HISTORY_LIMIT);
  assert.ok(findClipByIdOrSlug('farm-board'), 'slugged clip must survive rolling eviction');
  assert.equal(findClipByIdOrSlug(unslugged.id), undefined);
  assert.equal(existsSync(unsluggedBlob), false, 'evicted artifact blob must be deleted from disk');
});

test('dropPush/dropList and legacy clipPush/clipList share the exact same store and revision key', (t) => {
  t.after(clearClipsForTests);
  const key = { family: 'clipboard', scope: 'farm' } as const;
  const before = resourceRevisions.revision(key);

  const pushedDrop = dropPush(lane, { text: 'from drop.push', label: 'Board', slug: 'ops-board' });
  assert.equal(pushedDrop.drop.id, pushedDrop.clip.id);
  assert.equal(resourceRevisions.revision(key), before + 1);

  const pushedClip = clipPush(arthur, { text: 'from clip.push', label: 'Legacy' });
  assert.equal(pushedClip.clip.id, pushedClip.drop?.id);
  assert.equal(resourceRevisions.revision(key), before + 2);

  const { drops } = dropList();
  const { clips } = clipList();
  assert.equal(drops.length, 2);
  assert.deepEqual(drops, clips);
  assert.equal(findDropByIdOrSlug('ops-board')?.id, pushedDrop.drop.id);
  assert.equal(findClipByIdOrSlug('ops-board')?.id, pushedDrop.drop.id);
});
