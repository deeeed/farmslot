import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { evidenceBundleId, resolveEvidencePublishPolicy } from '@farmslot/protocol';

import { createEvidencePublisher, publishEvidence } from '../src/index.js';
import { parseS3Credential, s3Store } from '../src/s3-store.js';

import { blobs, reviewBundle } from './fixture.js';
import { type S3ServerOptions, startS3Server } from './s3-server.js';

const BLOBS = 4;
const KEYS = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'not/a+real=secret' };
const CREDENTIAL = `${KEYS.accessKeyId}:${KEYS.secretAccessKey}`;

async function bucket(t: TestContext, options: Partial<S3ServerOptions> = {}) {
  const server = await startS3Server({ ...KEYS, ...options });
  t.after(() => server.close());
  const publisher = (credential = CREDENTIAL, tier: 'org' | 'public' = 'org') =>
    createEvidencePublisher(
      resolveEvidencePublishPolicy({
        publish: {
          tier,
          credential: 'evidence-r2',
          sink: { kind: 's3', bucket: 'acme-evidence', endpoint: server.url, prefix: 'pr/' },
        },
      }),
      { resolveDir: (dir) => dir, credential: () => credential },
    );
  return { server, publisher };
}

test('a first publish stores blobs then the page, and a repeat only asks', async (t) => {
  const { server, publisher } = await bucket(t);
  const id = evidenceBundleId(reviewBundle()).slice('sha256:'.length);
  const first = await publishEvidence(reviewBundle(), blobs, await publisher());
  assert.equal(first.uploadedBlobs, BLOBS);
  assert.equal(first.reviewUrl, `${server.url}/acme-evidence/pr/bundles/${id}/index.html`);
  const puts = server.requests.filter((line) => line.startsWith('PUT'));
  assert.equal(puts.length, BLOBS + 2);
  assert.deepEqual(puts.slice(-2), [
    `PUT /acme-evidence/pr/bundles/${id}/bundle.json`,
    `PUT /acme-evidence/pr/bundles/${id}/index.html`,
  ]);
  for (const [sha256, bytes] of blobs)
    assert.deepEqual(
      new Uint8Array(server.objects.get(`/acme-evidence/pr/blobs/sha256/${sha256}`)!.bytes),
      bytes,
    );
  const types = [...server.objects.values()].map(({ type }) => type);
  assert.deepEqual(new Set(types), new Set(['image/webp', 'video/mp4', 'image/gif', 'application/json; charset=utf-8', 'text/html; charset=utf-8'])); // prettier-ignore
  server.requests.length = 0;
  const again = await publishEvidence(reviewBundle(), blobs, await publisher());
  assert.deepEqual([again.uploadedBlobs, again.reviewUrl], [0, first.reviewUrl]);
  assert.ok(server.requests.length > 0);
  assert.ok(server.requests.every((line) => line.startsWith('HEAD ')));
  for (const { bytes } of server.objects.values())
    for (const secret of Object.values(KEYS)) assert.ok(!bytes.includes(secret));
});

test('a refused key says what S3 said, stores nothing and is never quoted', async (t) => {
  const { server, publisher } = await bucket(t);
  const quoted = (error: Error & { code?: string }) =>
    /wrong-secret|not\/a\+real|AKID/u.test(error.message);
  const wrong = `${KEYS.accessKeyId}:wrong-secret`;
  await assert.rejects(
    publishEvidence(reviewBundle(), blobs, await publisher(wrong)),
    (error: Error & { code?: string }) =>
      error.code === 'EVIDENCE_SINK_REFUSED' &&
      /403 to HEAD/u.test(error.message) &&
      !quoted(error),
  );
  const { store } = s3Store(
    { kind: 's3', bucket: 'acme-evidence', endpoint: server.url },
    parseS3Credential(wrong),
  );
  await assert.rejects(
    store.put('x', new Uint8Array(), 'text/plain'),
    (error: Error) =>
      error.message === 'The evidence sink answered 403 to PUT x. SignatureDoesNotMatch',
  );
  assert.equal(server.objects.size, 0);
  for (const malformed of ['no-secret', 'a:', ':b', 'a:b:', 'a:b:c:d', 'a:b\nc'])
    await assert.rejects(
      publisher(malformed),
      (error: Error & { code?: string }) =>
        error.code === 'EVIDENCE_CREDENTIAL_INVALID' && !error.message.includes(malformed),
    );
});

test('a key that may not list the bucket fails closed instead of uploading blind', async (t) => {
  const { server, publisher } = await bucket(t, { hideMissing: true });
  await assert.rejects(publishEvidence(reviewBundle(), blobs, await publisher()), {
    code: 'EVIDENCE_SINK_REFUSED',
    message: /may list the bucket/u,
  });
  assert.equal(server.objects.size, 0);
});

test('temporary credentials and a named region are signed', async (t) => {
  const server = await startS3Server({ ...KEYS, sessionToken: 'token', region: 'eu-west-1' });
  t.after(() => server.close());
  const sink = { kind: 's3', bucket: 'acme', endpoint: server.url, region: 'eu-west-1' } as const;
  const { store } = s3Store(sink, parseS3Credential(`${CREDENTIAL}:token`));
  await store.put('a/b.txt', new TextEncoder().encode('hello'), 'text/plain');
  assert.deepEqual([await store.has('a/b.txt'), await store.has('a/c.txt')], [true, false]);
  const other = s3Store({ ...sink, region: 'us-east-1' }, parseS3Credential(`${CREDENTIAL}:token`));
  await assert.rejects(other.store.has('a/b.txt'), { code: 'EVIDENCE_SINK_REFUSED' });
  await assert.rejects(store.has('../other/x'), /object key/u);
});

test('public evidence of a private repository sends nothing without the opt-in', async (t) => {
  const { server, publisher } = await bucket(t, { publicRead: true });
  const bundle = { ...reviewBundle(), policy: { mode: 'clips', tier: 'public' } as const };
  const open = await publisher(CREDENTIAL, 'public');
  await assert.rejects(publishEvidence(bundle, blobs, open, { repoVisibility: 'private' }), {
    code: 'EVIDENCE_PUBLIC_FROM_PRIVATE',
  });
  assert.deepEqual(server.requests, []);
  const result = await publishEvidence(bundle, blobs, open, {
    repoVisibility: 'private',
    allowPublicFromPrivate: true,
  });
  assert.deepEqual([result.publicFromPrivate, result.openedAsReader], [true, true]);
});

test('the link is the public address plus the prefix, else the bucket itself', () => {
  const url = (sink: object) =>
    s3Store({ kind: 's3', bucket: 'acme', ...sink }, parseS3Credential(CREDENTIAL)).readUrl('k');
  assert.equal(url({ region: 'eu-west-1' }), 'https://acme.s3.eu-west-1.amazonaws.com/k');
  assert.equal(
    url({ region: 'eu-west-1', bucket: 'acme.evidence', prefix: 'pr/' }),
    'https://s3.eu-west-1.amazonaws.com/acme.evidence/pr/k',
  );
  assert.equal(url({ endpoint: 'https://r2.example/' }), 'https://r2.example/acme/k');
  assert.equal(
    url({ endpoint: 'https://r2.example', prefix: 'pr/', publicUrl: 'https://evidence.example/' }),
    'https://evidence.example/pr/k',
  );
});
