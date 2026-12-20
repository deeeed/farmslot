#!/usr/bin/env tsx
// ADR-082 Phase 2 proof: record a real browser run, publish it through the checkout CLI to an S3
// API over HTTP, publish it again, and read the page from the bucket with JavaScript off.
// The bucket is a local server that checks every signature itself. To use MinIO or R2 instead, set
// EVIDENCE_S3_ENDPOINT, EVIDENCE_S3_BUCKET (readable without a login) and EVIDENCE_S3_CREDENTIAL,
// and EVIDENCE_S3_PUBLIC_URL when readers use another address, as they must on R2.
// Needs Google Chrome (CHROME_PATH).
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { spawnWithStdin } from '@farmslot/protocol/node/spawn-with-stdin';

import { type S3Server, startS3Server } from '../packages/evidence-viewer/test/s3-server.js';

import {
  APP,
  readPage,
  recordRun,
  serve,
  SIZES,
  startChrome,
} from './lib/evidence-review-proof.mjs';

const source = fileURLToPath(new URL('../', import.meta.url));
const cli = path.join(source, 'packages/cli/bin/farmslot.mjs');
const KEYS = { accessKeyId: 'PROOFACCESSKEY', secretAccessKey: 'proof/secret+access=key' };
const external = process.env.EVIDENCE_S3_ENDPOINT;
const bucket = process.env.EVIDENCE_S3_BUCKET ?? 'evidence-proof';
const publicUrl = process.env.EVIDENCE_S3_PUBLIC_URL;
const credential =
  process.env.EVIDENCE_S3_CREDENTIAL ?? `${KEYS.accessKeyId}:${KEYS.secretAccessKey}`;
const secrets = credential.split(':');
// A fresh prefix keeps "first publish" true on a bucket that outlives this proof.
const prefix = `proof-${Date.now()}/`;

const started = Date.now();
const root = await mkdtemp(path.join(tmpdir(), 'evidence-s3-proof-'));
const servers: Server[] = [];
let chrome: ChildProcess | undefined;
let s3: S3Server | undefined;

const env: NodeJS.ProcessEnv = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(?:FARMSLOT_|GW_|EVIDENCE_S3_)/u.test(name)),
  ),
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
};

async function farmslot(args: string[], stdin = ''): Promise<{ code: number; out: string }> {
  const child = spawnWithStdin(
    process.execPath,
    [cli, '--json', ...args],
    { cwd: source, env },
    stdin,
  );
  let out = '';
  child.stdout.on('data', (chunk) => (out += String(chunk)));
  child.stderr.on('data', (chunk) => (out += String(chunk)));
  const [code] = (await once(child, 'close')) as [number];
  for (const secret of secrets) assert.ok(!out.includes(secret), `A secret reached: ${args[1]}`);
  return { code, out };
}

async function project(name: string, publish: Record<string, unknown>): Promise<void> {
  const dir = path.join(root, 'projects', name);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, 'project.json'),
    JSON.stringify({ name, evidence: { publish: { credential: 'evidence-r2', ...publish } } }),
  );
}

interface Published {
  bundleId: string;
  reviewUrl: string;
  uploadedBlobs: number;
  openedAsReader: boolean;
  publicFromPrivate: boolean;
  prSummary: string;
}
const bundleArgs = (run: string, name: string, ask = 'Add notes, and let me clear a search.') => [
  ...['recipe', 'bundle', run, '--publish', '--project', name],
  ...['--repo', 'pebble-labs/pebblenote', '--pr', '412', '--repo-visibility', 'private'],
  ...['--base', 'a'.repeat(40), '--head', 'b'.repeat(40), '--ask', ask],
];
async function publish(run: string, name: string, ...extra: string[]): Promise<Published> {
  const { code, out } = await farmslot([...bundleArgs(run, name), ...extra]);
  assert.equal(code, 0, out);
  return JSON.parse(out) as Published;
}
async function refused(run: string, name: string, expected: RegExp, ask?: string): Promise<void> {
  const { code, out } = await farmslot(bundleArgs(run, name, ask));
  assert.notEqual(code, 0, `${name} must fail`);
  assert.match(out, expected);
}

try {
  const browser = await startChrome(await mkdtemp(path.join(root, 'chrome-')));
  chrome = browser.chrome;
  const app = await serve(async () => ({ type: 'text/html', body: APP }));
  servers.push(app.server);
  if (!external) s3 = await startS3Server({ ...KEYS, publicRead: true });
  const endpoint = external ?? s3!.url;
  const sink = { kind: 's3', bucket, endpoint, prefix };
  await Promise.all([
    project('org', { sink: { ...sink, publicUrl: 'https://evidence.example' } }),
    project('gif', {
      sink: { ...sink, publicUrl: 'https://evidence.example' },
      mode: 'clips',
      gifPreview: true,
    }),
    project('wrong', { sink, credential: 'wrong' }),
    project('missing', { sink, credential: 'missing' }),
    project('closed', { sink, tier: 'public' }),
    project('opted-in', {
      sink: { ...sink, ...(publicUrl ? { publicUrl } : {}) },
      tier: 'public',
      allowPublicFromPrivate: true,
    }),
  ]);
  const [run] = await Promise.all([
    recordRun(browser.port, `${app.url}/`, path.join(root, 'run-1')),
    ...[
      ['evidence-r2', credential],
      ['wrong', `${secrets[0]}:not-the-secret`],
    ].map(async ([name, secret]) => {
      const { code, out } = await farmslot(['credential', 'sink', name!], secret);
      assert.equal(code, 0, out);
    }),
  ]);

  // Refusals first, side by side: none of them may leave anything in the bucket.
  await Promise.all([
    refused(run, 'missing', /FARMSLOT_EVIDENCE_TOKEN_MISSING/u),
    refused(run, 'closed', /EVIDENCE_PUBLIC_FROM_PRIVATE/u),
    refused(run, 'org', /EVIDENCE_BUNDLE_PRIVATE/u, `Use ${secrets[1]} to sign in.`),
  ]);
  if (s3) assert.deepEqual(s3.requests, [], 'A refusal must come before any request');
  await refused(run, 'wrong', /EVIDENCE_SINK_REFUSED/u);
  if (s3) assert.equal(s3.objects.size, 0);

  const first = await publish(run, 'org');
  assert.ok(first.uploadedBlobs > 0);
  const hex = first.bundleId.slice('sha256:'.length);
  const page = `${prefix}bundles/${hex}/index.html`;
  assert.equal(first.reviewUrl, `https://evidence.example/${page}`);
  assert.match(first.prSummary, /^❌ The recipe run failed\.$/mu);
  assert.match(first.prSummary, /\| AC-1 \| .* \| ✅ proven \| 1 proven \|/u);
  assert.match(first.prSummary, /\| AC-2 \| .* \| ❌ failed \| 1 failed \|/u);
  assert.ok(first.prSummary.endsWith(`[Open Evidence Review](${first.reviewUrl})`));
  if (s3) {
    const puts = s3.requests.filter((line) => line.startsWith('PUT'));
    assert.equal(puts.length, first.uploadedBlobs + 2);
    assert.ok(puts.at(-1)!.endsWith('/index.html'), 'The page goes last');
    for (const { bytes } of s3.objects.values())
      for (const secret of secrets) assert.ok(!bytes.includes(secret));
    s3.requests.length = 0;
  }
  const again = await publish(run, 'org');
  assert.deepEqual([again.bundleId, again.uploadedBlobs], [first.bundleId, 0]);
  const repeat = s3 && [...new Set(s3.requests.map((line) => line.split(' ')[0]))];
  if (repeat) assert.deepEqual(repeat, ['HEAD'], 'A repeat only asks what is there');

  // The per-PR override, both ways: off sends nothing and keeps the table; clips with the
  // project's opt-in shows one GIF from the bucket, and stills over that project shows none.
  if (s3) s3.requests.length = 0;
  const off = await publish(run, 'org', '--evidence', 'off');
  assert.match(off.prSummary, /^Evidence media is off for this pull request: verdicts only\.$/mu);
  assert.match(off.prSummary, /\| AC-2 \| .* \| ❌ failed \| 1 failed \|/u);
  assert.doesNotMatch(off.prSummary, /Open Evidence Review|https:/u);
  if (s3) assert.deepEqual(s3.requests, [], 'Mode off sends nothing');
  const clips = await publish(run, 'gif');
  const gif = /^!\[AC-\d preview\]\(https:\/\/evidence\.example\/(\S+)\)$/mu.exec(clips.prSummary);
  assert.ok(gif, clips.prSummary);
  assert.ok(gif[1]!.startsWith(`${prefix}blobs/sha256/`));
  if (s3) {
    const stored = [...s3.objects.entries()].find(([key]) => key.endsWith(gif[1]!))?.[1];
    assert.ok(stored, `The GIF is in the bucket: ${gif[1]}`);
    assert.equal(Buffer.from(stored.bytes).toString('latin1', 0, 4), 'GIF8');
    assert.ok(stored.bytes.byteLength <= 2 * 1024 * 1024, 'The GIF keeps its 2 MB budget');
  }
  assert.doesNotMatch((await publish(run, 'gif', '--evidence', 'stills')).prSummary, /preview/u);

  const open = await publish(run, 'opted-in');
  assert.deepEqual([open.publicFromPrivate, open.openedAsReader], [true, true]);
  assert.equal(open.uploadedBlobs, 0, 'Another tier reuses the same media');
  assert.doesNotMatch(open.prSummary, /127\.0\.0\.1|localhost/u);

  const views = await Promise.all(
    SIZES.map(async (size) => {
      const name = `${size.width}x${size.height} js off`;
      assert.deepEqual(await readPage(browser.port, open.reviewUrl, size, false), [], name);
      return name;
    }),
  );
  console.log(
    JSON.stringify({
      pass: true,
      endpoint: external ? 'external' : 'local',
      bundleId: first.bundleId,
      uploadedBlobs: first.uploadedBlobs,
      repeatMethods: repeat ?? 'not observed',
      views,
      prSummary: first.prSummary,
      gifPreview: clips.prSummary.split('\n').find((line) => line.startsWith('![')),
      seconds: (Date.now() - started) / 1000,
    }),
  );
} finally {
  for (const server of servers) server.close();
  await s3?.close();
  if (chrome && chrome.exitCode === null) {
    const exited = once(chrome, 'exit');
    chrome.kill();
    await exited;
  }
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
