#!/usr/bin/env tsx
// ADR-082 proof: record a real browser run, bundle it through the checkout CLI, then read the
// published page in headless Chrome over http and file, at both sizes, with JavaScript on and off.
// Needs Google Chrome (CHROME_PATH) and ffmpeg (FFMPEG_PATH).
import assert from 'node:assert/strict';
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { assertEvidenceReviewBundle, type RecipeActionManifestDocument } from '@farmslot/protocol';

import { createStandardCoreAdapters } from '../packages/recipe-runner/src/adapters/core.js';
import { createStandardUiAdapters } from '../packages/recipe-runner/src/adapters/ui.js';
import { createRecipeRunner } from '../packages/recipe-runner/src/core/runner.js';
import { createCdpVideoRecorder } from '../packages/recipe-runner/src/recording/cdp-video-recorder.js';
import {
  type CdpTargetInfo,
  CdpWebPage,
  createCdpWebUiTransport,
  sleep,
} from '../packages/recipe-runner/src/runtime/cdp.js';

const source = fileURLToPath(new URL('../', import.meta.url));
const cli = path.join(source, 'packages/cli/bin/farmslot.mjs');
const chromePath =
  process.env.CHROME_PATH ??
  (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    : 'google-chrome');
const SIZES = [
  { width: 1280, height: 860, mobile: false },
  { width: 375, height: 812, mobile: true },
];
const TABS = ['evidence', 'story', 'eval', 'comment'];

/** A small notes app whose Clear button never turns on, so one criterion passes and one fails. */
const APP = `<!doctype html><meta charset="utf-8"><title>Pebblenote</title>
<style>body{font:20px system-ui;padding:32px;background:#f4f1ea}button,input{font:inherit;padding:8px}li{padding:6px}</style>
<h1>Pebblenote</h1><button id="add">New note</button> <input data-testid="search" placeholder="Search"> <button id="clear" disabled>Clear</button>
<ul id="notes"><li>Buy lamp oil</li></ul><p id="status">1 note</p>
<script>const status=document.getElementById('status'),add=document.getElementById('add'),notes=document.getElementById('notes');
add.onclick=()=>{const li=document.createElement('li');li.textContent='Untitled note';notes.append(li);status.textContent=notes.children.length+' notes'};</script>`;

async function serve(respond: (url: string) => Promise<{ type: string; body: string | Buffer }>) {
  const server = createServer((req, res) => {
    respond(new URL(req.url ?? '/', 'http://local').pathname).then(
      ({ type, body }) => {
        const bytes = Buffer.from(body);
        // Chrome seeks media through ranges.
        const range = /^bytes=(\d+)-(\d*)$/u.exec(req.headers.range ?? '');
        const from = range ? Number(range[1]) : 0;
        const to = range?.[2] ? Number(range[2]) : bytes.length - 1;
        res.writeHead(range ? 206 : 200, {
          'content-type': type,
          'accept-ranges': 'bytes',
          ...(range ? { 'content-range': `bytes ${from}-${to}/${bytes.length}` } : {}),
        });
        res.end(bytes.subarray(from, to + 1));
      },
      () => res.writeHead(404).end(),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, url: `http://127.0.0.1:${address.port}` };
}

async function startChrome(profile: string): Promise<{ chrome: ChildProcess; port: number }> {
  const chrome = spawn(
    chromePath,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--window-size=1280,860',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  const exited = once(chrome, 'exit').then(() => {
    throw new Error('Chrome exited before it opened its debugging port.');
  });
  const deadline = Date.now() + 30_000;
  const ready = (async () => {
    while (Date.now() < deadline) {
      if ((await readdir(profile)).includes('DevToolsActivePort')) {
        const port = Number(
          (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0],
        );
        if (port) return port;
      }
      await sleep(50);
    }
    throw new Error('Chrome did not open its debugging port in 30 s.');
  })();
  return { chrome, port: await Promise.race([ready, exited]) };
}

async function openPage(port: number): Promise<{ page: CdpWebPage; close(): Promise<void> }> {
  const response = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
  const target = (await response.json()) as CdpTargetInfo;
  const page = await CdpWebPage.connectToTarget(target);
  return {
    page,
    async close() {
      page.session.close();
      await fetch(`http://127.0.0.1:${port}/json/close/${target.id}`);
    },
  };
}

async function recordRun(port: number, appUrl: string, dir: string): Promise<string> {
  const actions = ['end', 'ui.press', 'ui.screenshot', 'ui.set_input', 'ui.wait_for'];
  const example = JSON.parse(
    await readFile(
      path.join(source, 'docs/examples/recipes/example-browser-v1.action-manifest.json'),
      'utf8',
    ),
  ) as RecipeActionManifestDocument;
  const waitFor = example.actions['ui.wait_for']!;
  const actionManifest: RecipeActionManifestDocument = {
    ...example,
    actions: {
      ...Object.fromEntries(actions.map((action) => [action, example.actions[action]!])),
      'ui.wait_for': {
        ...waitFor,
        schema: {
          type: 'object',
          properties: {
            ...(waitFor.schema?.properties as Record<string, unknown>),
            enabled: { type: 'boolean' },
          },
          additionalProperties: false,
        },
      },
    },
  };
  const recipe = {
    $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
    title: 'Create and search notes',
    description: 'Add a note, then type a search and look for a way to clear it.',
    proofTargets: [
      { id: 'AC-1', claim: 'New note adds a note and updates the count.', proofMode: 'state' },
      { id: 'AC-2', claim: 'Clear turns on once a search is typed.', proofMode: 'state' },
    ],
    workflow: {
      entry: 'add',
      nodes: {
        add: {
          action: 'ui.press',
          selector: '#add',
          intent: 'Add a note with the New note button.',
          next: 'added',
        },
        added: {
          action: 'ui.wait_for',
          selector: '#status',
          text: '2 notes',
          proves: ['AC-1'],
          intent: 'The count reads two notes.',
          next: 'shot',
        },
        shot: {
          action: 'ui.screenshot',
          path: 'screenshots/added.png',
          intent: 'Keep the list with the new note.',
          next: 'search',
        },
        search: {
          action: 'ui.set_input',
          test_id: 'search',
          value: 'zebra',
          intent: 'Search for a word no note contains.',
          next: 'shot-search',
        },
        'shot-search': {
          action: 'ui.screenshot',
          path: 'screenshots/search.png',
          intent: 'Keep the list after the search.',
          next: 'clearable',
        },
        clearable: {
          action: 'ui.wait_for',
          selector: '#clear',
          expected: 'visible',
          enabled: true,
          timeout_ms: 1_000,
          proves: ['AC-2'],
          intent: 'The Clear button is on.',
          next: 'done',
        },
        done: { action: 'end', status: 'pass' },
      },
    },
  };
  const { page, close } = await openPage(port);
  try {
    await page.navigate(appUrl);
    const runner = createRecipeRunner({
      actionManifest,
      hud: false,
      defaultSource: { kind: 'operator', trust: 'trusted', name: 'evidence review proof' },
      adapters: [
        ...createStandardCoreAdapters({ actions }),
        ...createStandardUiAdapters({
          transport: createCdpWebUiTransport({ withPage: async (_input, use) => use(page) }),
          actions,
        }),
      ],
      recording: {
        videoRecorder: createCdpVideoRecorder({ cdpPort: port, urlIncludes: appUrl }),
        targetProvider: {
          async resolveRecordingTarget() {
            return { kind: 'window-id', windowId: 'evidence-review-proof' };
          },
        },
      },
    });
    const result = await runner.run({
      recipeDocument: recipe,
      artifactsDir: dir,
      projectRoot: path.dirname(dir),
      recordVideo: { mode: 'full-run' },
    });
    assert.equal(result.status, 'fail', 'The dead Clear button must fail the run');
    return dir;
  } finally {
    await close();
  }
}

async function bundleRun(runDir: string, out: string, mode: string) {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      ...[cli, '--json', 'recipe', 'bundle', runDir, '--out', out, '--mode', mode],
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

/** Everything wrong with one tab, read from the laid-out page. */
const INSPECT = `(() => {
  const wide = [...document.querySelectorAll('main *')].filter((el) => {
    const box = el.getBoundingClientRect();
    return box.width && box.right > WIDTH + 1 && !el.closest('pre,.scroll');
  });
  const images = [...document.images].filter((image) => image.checkVisibility());
  return {
    overflow: document.documentElement.scrollWidth - WIDTH,
    wide: wide.map((el) => el.tagName),
    scripts: document.querySelectorAll('script').length,
    forms: document.querySelectorAll('form').length,
    images: images.length,
    unloaded: images.filter((image) => !image.complete || !image.naturalWidth).length,
    shown: [...document.querySelectorAll('.panel')]
      .filter((panel) => panel.checkVisibility()).map((panel) => panel.className),
  };
})()`;
interface Inspection {
  overflow: number;
  wide: string[];
  scripts: number;
  forms: number;
  images: number;
  unloaded: number;
  shown: string[];
}

async function click(page: CdpWebPage, selector: string): Promise<void> {
  const point = await page.evaluate<{ x: number; y: number }>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    el.scrollIntoView({ block: 'center' });
    const box = el.getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  })()`);
  for (const type of ['mousePressed', 'mouseReleased'])
    await page.session.call('Input.dispatchMouseEvent', {
      type,
      ...point,
      button: 'left',
      clickCount: 1,
    });
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 10_000;
  let value = await read();
  while (!done(value) && Date.now() < deadline) {
    await sleep(50);
    value = await read();
  }
  return value;
}

/** Opens the page as one reader would and returns what is wrong with it. */
async function readPage(
  port: number,
  url: string,
  size: (typeof SIZES)[number],
  javascript: boolean,
  screenshot?: string,
): Promise<string[]> {
  const problems: string[] = [];
  const { page, close } = await openPage(port);
  const { session } = page;
  try {
    session.on('Runtime.consoleAPICalled', (event) => problems.push(`console ${event.type}`));
    session.on('Runtime.exceptionThrown', () => problems.push('page exception'));
    session.on('Log.entryAdded', (event) => {
      const entry = event.entry as { level: string; text: string };
      if (entry.level === 'error' || entry.level === 'warning') problems.push(entry.text);
    });
    await Promise.all([session.call('Log.enable'), session.call('Page.enable')]);
    await session.call('Emulation.setScriptExecutionDisabled', { value: !javascript });
    await session.call('Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: 1 });
    const loaded = new Promise((resolve) => session.on('Page.loadEventFired', resolve));
    await session.call('Page.navigate', { url });
    await loaded;
    const inspect = () =>
      page.evaluate<Inspection>(INSPECT.replaceAll('WIDTH', String(size.width)));
    let images = 0;
    for (const tab of TABS) {
      await click(page, `label[for=tab-${tab}]`);
      const seen = await until(inspect, (value) => !value.unloaded);
      images += seen.images;
      if (seen.shown.join() !== `panel p-${tab}`)
        problems.push(`${tab}: shows ${seen.shown.join()}`);
      if (seen.overflow > 0) problems.push(`${tab}: ${seen.overflow}px sideways overflow`);
      if (seen.wide.length) problems.push(`${tab}: too wide: ${seen.wide.join()}`);
      if (seen.scripts) problems.push(`${tab}: has a script`);
      if (seen.forms) problems.push(`${tab}: has a form`);
      if (seen.unloaded) problems.push(`${tab}: ${seen.unloaded} images did not load`);
      if (screenshot) {
        const shot = await session.call<{ data: string }>('Page.captureScreenshot', {
          format: 'png',
        });
        await writeFile(`${screenshot}-${tab}.png`, Buffer.from(shot.data, 'base64'));
      }
    }
    if (images < 3) problems.push(`only ${images} images across the tabs`);
    await click(page, 'label[for=tab-evidence]');
    const video = 'document.querySelector(".p-evidence video")';
    if (await page.evaluate<boolean>(`Boolean(${video})`)) {
      // The browser's own controls differ by size; the Space key plays on all of them.
      await page.evaluate(`${video}.focus()`);
      const space = { key: ' ', code: 'Space', windowsVirtualKeyCode: 32 };
      await session.call('Input.dispatchKeyEvent', { type: 'keyDown', text: ' ', ...space });
      await session.call('Input.dispatchKeyEvent', { type: 'keyUp', ...space });
      const playing = await until(
        () =>
          page.evaluate<{ at: number; width: number; error?: string }>(
            `(() => { const v = ${video}; return { at: v.currentTime, width: v.videoWidth, error: v.error?.message }; })()`,
          ),
        (value) => value.at > 0 || Boolean(value.error),
      );
      if (!playing.at || !playing.width)
        problems.push(`video did not play: ${JSON.stringify(playing)}`);
    }
    return problems;
  } finally {
    await close();
  }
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
