import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { evidenceBundleId, resolveEvidencePublishPolicy } from '@farmslot/protocol';

import { createEvidencePublisher, directoryStore, publishEvidence } from '../src/index.js';

import { blobs, reviewBundle } from './fixture.js';

const BLOBS = 4;

function folder(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-publish-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const localDrop = (dir: string) =>
  createEvidencePublisher(
    resolveEvidencePublishPolicy({ publish: { sink: { kind: 'local-drop', dir } } }),
    { resolveDir: (value) => value },
  );

test('a folder holds a page whose links resolve, and a repeat uploads nothing', async (t) => {
  const dir = folder(t);
  const bundle = reviewBundle();
  const id = evidenceBundleId(bundle);
  const first = await publishEvidence(bundle, blobs, await localDrop(dir));
  assert.equal(first.uploadedBlobs, BLOBS);
  const page = fileURLToPath(first.reviewUrl);
  const stored = fs.readFileSync(fileURLToPath(first.bundleUrl!));
  assert.equal(`sha256:${createHash('sha256').update(stored).digest('hex')}`, id);
  const links = [...fs.readFileSync(page, 'utf8').matchAll(/(?:src|poster)="([^"]+)"/gu)];
  for (const [, link] of links) assert.ok(fs.existsSync(path.resolve(path.dirname(page), link!)));
  const written = fs.statSync(page).mtimeMs;
  const again = await publishEvidence(bundle, blobs, await localDrop(dir));
  assert.deepEqual([again.uploadedBlobs, again.reviewUrl], [0, first.reviewUrl]);
  assert.equal(fs.statSync(page).mtimeMs, written);
  // A repeat repairs a blob the folder has lost.
  fs.rmSync(path.join(dir, 'blobs/sha256', [...blobs.keys()][0]!));
  assert.equal((await publishEvidence(bundle, blobs, await localDrop(dir))).uploadedBlobs, 1);
  // Another verdict is another page, over the blobs already there.
  bundle.criteria[0]!.cases[1]!.verdict = 'missing';
  bundle.criteria[0]!.verdict = 'missing';
  bundle.criteria[0]!.counts = { proven: 1, failed: 0, missing: 1, scopeReview: 0 };
  const changed = await publishEvidence(bundle, blobs, await localDrop(dir));
  assert.notEqual(changed.bundleId, first.bundleId);
  assert.equal(changed.uploadedBlobs, 0);
});

test('a missing or altered blob stops the publish before anything is written', async (t) => {
  const dir = folder(t);
  const altered = new Map(blobs);
  altered.set([...blobs.keys()][0]!, new TextEncoder().encode('change'));
  for (const bytes of [new Map<string, Uint8Array>(), altered])
    await assert.rejects(publishEvidence(reviewBundle(), bytes, await localDrop(dir)), {
      code: 'EVIDENCE_BLOB_MISMATCH',
    });
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a folder sink never writes through a link or outside its root', async (t) => {
  const [dir, outside] = [folder(t), folder(t)];
  fs.symlinkSync(outside, path.join(dir, 'blobs'));
  await assert.rejects(publishEvidence(reviewBundle(), blobs, await localDrop(dir)), {
    code: 'EVIDENCE_SINK_REFUSED',
  });
  assert.deepEqual(fs.readdirSync(outside), []);
  const store = directoryStore(dir);
  for (const key of ['../x', 'a/../../x', '/etc/x', 'a//b', ''])
    await assert.rejects(store.put(key, new Uint8Array(), 'text/plain'), /object key/u, key);
});

/**
 * An org artifact service: bearer-only HEAD and PUT over an in-memory store. `open` also serves
 * GET to anyone, as a public bucket does.
 */
async function artifactService(
  t: TestContext,
  { redirect, open = false }: { redirect?: string; open?: boolean } = {},
) {
  const objects = new Map<string, { type: string; bytes: Buffer }>();
  const puts: string[] = [];
  let requests = 0;
  const server = http.createServer((request, response) => {
    requests += 1;
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const key = request.url!.slice('/evidence/'.length);
      if (redirect) response.writeHead(307, { location: redirect });
      else if (open && request.method === 'GET') response.writeHead(objects.has(key) ? 200 : 404);
      else if (request.headers.authorization !== 'Bearer s3cret-token') response.writeHead(403);
      else if (request.method === 'PUT') {
        puts.push(key);
        objects.set(key, {
          type: String(request.headers['content-type']),
          bytes: Buffer.concat(chunks),
        });
        response.writeHead(201);
      } else response.writeHead(objects.has(key) ? 200 : 404);
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/evidence`;
  const publisher = (secret: string, publicUrl = 'https://evidence.example/r') =>
    createEvidencePublisher(
      resolveEvidencePublishPolicy({
        publish: {
          credential: 'evidence',
          sink: { kind: 'http', url, publicUrl },
        },
      }),
      { resolveDir: (value) => value, credential: () => secret },
    );
  return { url, objects, requests: () => requests, puts, publisher };
}

test('the http sink stores blobs before the page and never repeats its credential', async (t) => {
  const service = await artifactService(t);
  const result = await publishEvidence(
    reviewBundle(),
    blobs,
    await service.publisher('s3cret-token'),
  );
  const hex = result.bundleId.slice('sha256:'.length);
  assert.equal(result.reviewUrl, `https://evidence.example/r/bundles/${hex}/index.html`);
  assert.deepEqual(service.puts.slice(-2), [
    `bundles/${hex}/bundle.json`,
    `bundles/${hex}/index.html`,
  ]);
  assert.equal(service.objects.get(`bundles/${hex}/index.html`)!.type, 'text/html; charset=utf-8');
  assert.equal(service.puts.length, BLOBS + 2);
  await publishEvidence(reviewBundle(), blobs, await service.publisher('s3cret-token'));
  assert.equal(service.puts.length, BLOBS + 2);
  for (const { bytes } of service.objects.values()) assert.ok(!bytes.includes('s3cret-token'));
  await assert.rejects(
    publishEvidence(reviewBundle(), blobs, await service.publisher('wrong-token')),
    (error: Error & { code?: string }) =>
      error.code === 'EVIDENCE_SINK_REFUSED' && !error.message.includes('wrong-token'),
  );
});

test('a redirecting sink gets no evidence past the configured address', async (t) => {
  const outside = await artifactService(t);
  const service = await artifactService(t, { redirect: `${outside.url}/bundle.json` });
  await assert.rejects(
    publishEvidence(reviewBundle(), blobs, await service.publisher('s3cret-token')),
    TypeError,
  );
  assert.equal(outside.requests(), 0);
});

test('public evidence needs the opt-in, and a page a reader can open', async (t) => {
  const bundle = { ...reviewBundle(), policy: { mode: 'clips', tier: 'public' } as const };
  const open = await artifactService(t, { open: true });
  const publisher = await open.publisher('s3cret-token', open.url);
  for (const access of [undefined, { repoVisibility: 'private' }] as const)
    await assert.rejects(publishEvidence(bundle, blobs, publisher, access), {
      code: 'EVIDENCE_PUBLIC_FROM_PRIVATE',
    });
  assert.equal(open.requests(), 0);
  const optedIn = { repoVisibility: 'private', allowPublicFromPrivate: true } as const;
  const result = await publishEvidence(bundle, blobs, publisher, optedIn);
  assert.deepEqual([result.publicFromPrivate, result.openedAsReader], [true, true]);
  const closed = await artifactService(t);
  await assert.rejects(
    publishEvidence(bundle, blobs, await closed.publisher('s3cret-token', closed.url), {
      repoVisibility: 'public',
    }),
    { code: 'EVIDENCE_PAGE_UNREACHABLE' },
  );
});

test('s3 runs through the host client, and refuses without one', async () => {
  const policy = resolveEvidencePublishPolicy({
    publish: {
      credential: 'evidence-r2',
      sink: { kind: 's3', bucket: 'acme', endpoint: 'https://account.r2.cloudflarestorage.com' },
    },
  });
  const resolveDir = (value: string) => value;
  const unread = () => assert.fail('No client, so the credential is never read');
  await assert.rejects(createEvidencePublisher(policy, { resolveDir, credential: unread }), {
    code: 'EVIDENCE_SINK_UNAVAILABLE',
  });
  const keys = new Set<string>();
  const publisher = await createEvidencePublisher(policy, {
    resolveDir,
    credential: () => 'secret',
    s3: (sink, credential) => {
      assert.deepEqual([sink.bucket, credential], ['acme', 'secret']);
      return {
        store: {
          has: async (key) => keys.has(key),
          put: async (key) => void keys.add(key),
        },
        readUrl: (key) => `https://evidence.example/${key}`,
      };
    },
  });
  const result = await publishEvidence(reviewBundle(), blobs, publisher);
  assert.match(result.reviewUrl, /^https:\/\/evidence\.example\/bundles\/.*index\.html$/u);
  assert.equal(keys.size, BLOBS + 2);
});

test('a sink never publishes a tier it cannot enforce', async (t) => {
  const bundle = { ...reviewBundle(), policy: { mode: 'clips', tier: 'signed' } as const };
  await assert.rejects(publishEvidence(bundle, blobs, await localDrop(folder(t))), {
    code: 'EVIDENCE_TIER_UNSUPPORTED',
  });
});
