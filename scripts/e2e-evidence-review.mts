#!/usr/bin/env tsx
// ADR-082 proof: record a real browser run, bundle it through the checkout CLI, then read the
// published page in headless Chrome over http and file, at both sizes, with JavaScript on and off.
// Needs Google Chrome (CHROME_PATH) and ffmpeg (FFMPEG_PATH).
import assert from 'node:assert/strict';
import { type ChildProcess, execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { assertEvidenceReviewBundle } from '@farmslot/protocol';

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
async function bundleRun(runDir: string, out: string, mode: string) {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      ...[cli, '--json', 'recipe', 'bundle', runDir, '--out', out, '--evidence', mode],
      ...['--repo', 'pebble-labs/pebblenote', '--pr', '412', '--base', 'a'.repeat(40)],
      ...['--head', 'b'.repeat(40), '--ask', 'Add notes, and let me clear a search.'],
    ],
    { cwd: source, timeout: 120_000, maxBuffer: 1024 * 1024 },
  );
  const result = JSON.parse(stdout) as { bundleId: string };
  const folder = path.join(out, 'bundles', result.bundleId.replace('sha256:', ''));
  const bundle: unknown = JSON.parse(await readFile(path.join(folder, 'bundle.json'), 'utf8'));
  assertEvidenceReviewBundle(bundle);
  return { id: result.bundleId, folder, bundle };
}

const started = Date.now();
const root = await mkdtemp(path.join(tmpdir(), 'evidence-review-proof-'));
const keep = process.env.FARMSLOT_EVIDENCE_PROOF_DIR;
const servers: Server[] = [];
let chrome: ChildProcess | undefined;
try {
  const profile = await mkdtemp(path.join(root, 'chrome-'));
  const browser = await startChrome(profile);
  chrome = browser.chrome;
  const app = await serve(async () => ({ type: 'text/html', body: APP }));
  servers.push(app.server);
  const run = await recordRun(browser.port, `${app.url}/`, path.join(root, 'run-1'));

  const out = path.join(root, 'out');
  const [first, again, stills] = await Promise.all([
    bundleRun(run, out, 'clips'),
    bundleRun(run, path.join(root, 'again'), 'clips'),
    bundleRun(run, path.join(root, 'stills'), 'stills'),
  ]);
  assert.equal(first.id, again.id, 'The same run must give the same bundle id');
  assert.deepEqual(
    first.bundle.criteria.map(({ id, verdict }) => [id, verdict]),
    [
      ['AC-1', 'proven'],
      ['AC-2', 'failed'],
    ],
    JSON.stringify(first.bundle.story),
  );
  const cases = first.bundle.criteria.flatMap((criterion) => criterion.cases);
  assert.ok(
    cases.every((entry) => entry.clip),
    `Each case has its own clip: ${JSON.stringify(cases)}`,
  );
  assert.ok(stills.bundle.criteria.every(({ cases: own }) => own.every((entry) => !entry.clip)));
  assert.ok(stills.bundle.story.some((step) => step.stills.length));

  const site = await serve(async (url) => {
    const file = path.join(out, path.normalize(url));
    const body = await readFile(file);
    const type = file.endsWith('.html') ? 'text/html' : sniff(body);
    return { type, body };
  });
  servers.push(site.server);
  const page = path.join(first.folder, 'index.html');
  const places = {
    http: `${site.url}/${path.relative(out, page)}`,
    file: pathToFileURL(page).href,
  };
  const results: string[] = [];
  for (const [place, url] of Object.entries(places))
    await Promise.all(
      SIZES.flatMap((size) =>
        [true, false].map(async (javascript) => {
          const name = `${place} ${size.width}x${size.height} js ${javascript ? 'on' : 'off'}`;
          const shot =
            keep && place === 'http' && javascript ? path.join(keep, `${size.width}`) : undefined;
          assert.deepEqual(await readPage(browser.port, url, size, javascript, shot), [], name);
          results.push(name);
        }),
      ),
    );
  assert.deepEqual(
    await readPage(
      browser.port,
      pathToFileURL(path.join(stills.folder, 'index.html')).href,
      SIZES[1]!,
      false,
    ),
    [],
    'stills',
  );

  // The same reader must notice a page that breaks each promise.
  const broken = path.join(first.folder, 'broken.html');
  await writeFile(
    broken,
    (await readFile(page, 'utf8'))
      .replace('</main>', '</main><form></form><script>1</script>')
      .replace('<h1>', '<h1 style="width:2000px">')
      .replace('<h2>', '<h2 style="width:2000px">')
      .replace(/(<img src=")[^"]*/u, '$1missing.webp')
      .replace(/(<video[^>]* src=")[^"]*/u, '$1missing.mp4'),
  );
  const noticed = (await readPage(browser.port, pathToFileURL(broken).href, SIZES[1]!, true)).join(
    '\n',
  );
  for (const expected of [
    /sideways overflow/u,
    /too wide/u,
    /has a script/u,
    /has a form/u,
    /video did not play/u,
    /did not load/u,
    /violates/u,
  ])
    assert.match(noticed, expected);
  console.log(
    JSON.stringify({
      pass: true,
      bundleId: first.id,
      views: results,
      seconds: (Date.now() - started) / 1000,
    }),
  );
} finally {
  for (const server of servers) server.close();
  if (chrome && chrome.exitCode === null) {
    const exited = once(chrome, 'exit');
    chrome.kill();
    await exited;
  }
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/** Blobs have no extension; a host stores the type it was given at upload. */
function sniff(bytes: Buffer): string {
  if (bytes.toString('latin1', 4, 8) === 'ftyp') return 'video/mp4';
  if (bytes.toString('latin1', 0, 4) === 'GIF8') return 'image/gif';
  return bytes.toString('latin1', 0, 4) === 'RIFF' ? 'image/webp' : 'application/json';
}
