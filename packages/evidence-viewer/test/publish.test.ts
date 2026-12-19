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

import { createEvidencePublisher, publishEvidence } from '../src/index.js';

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
  const again = await publishEvidence(bundle, new Map(), await localDrop(dir));
  assert.deepEqual([again.uploadedBlobs, again.reviewUrl], [0, first.reviewUrl]);
  assert.equal(fs.statSync(page).mtimeMs, written);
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

/** An org artifact service: bearer-only HEAD and PUT over an in-memory store. */
async function artifactService(t: TestContext, redirect?: string) {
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
  const publisher = (secret: string) =>
    createEvidencePublisher(
      resolveEvidencePublishPolicy({
        publish: {
          credential: 'evidence',
          sink: { kind: 'http', url, publicUrl: 'https://evidence.example/r' },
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
  const service = await artifactService(t, `${outside.url}/bundle.json`);
  await assert.rejects(
    publishEvidence(reviewBundle(), blobs, await service.publisher('s3cret-token')),
    TypeError,
  );
  assert.equal(outside.requests(), 0);
});

test('s3 runs through the host client, and refuses without one', async () => {
  const policy = resolveEvidencePublishPolicy({
    publish: {
      tier: 'signed',
      credential: 'evidence-r2',
      sink: { kind: 's3', bucket: 'acme', endpoint: 'https://account.r2.cloudflarestorage.com' },
    },
  });
  const host = { resolveDir: (value: string) => value, credential: () => 'secret' };
  await assert.rejects(createEvidencePublisher(policy, host), {
    code: 'EVIDENCE_SINK_UNAVAILABLE',
  });
  const keys = new Set<string>();
  const publisher = await createEvidencePublisher(policy, {
    ...host,
    s3: (sink, credential) => {
      assert.deepEqual([sink.bucket, credential], ['acme', 'secret']);
      return {
        store: {
          has: async (key) => keys.has(key),
          put: async (key) => void keys.add(key),
        },
        readUrl: (key) => `https://signed.example/${key}?signature=1`,
      };
    },
  });
  const bundle = reviewBundle();
  const result = await publishEvidence(
    { ...bundle, policy: { mode: 'clips', tier: 'signed' } },
    blobs,
    publisher,
  );
  assert.match(result.reviewUrl, /index\.html\?signature=1$/u);
  assert.equal(keys.size, BLOBS + 2);
});

test('a sink never publishes a tier it cannot enforce', async (t) => {
  const bundle = { ...reviewBundle(), policy: { mode: 'clips', tier: 'signed' } as const };
  await assert.rejects(publishEvidence(bundle, blobs, await localDrop(folder(t))), {
    code: 'EVIDENCE_TIER_UNSUPPORTED',
  });
});
