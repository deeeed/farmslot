// What the ADR-082 proofs share: a real recorded browser run, and a reader in headless Chrome.
// Needs Google Chrome (CHROME_PATH).
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { RecipeActionManifestDocument } from '@farmslot/protocol';

import { createStandardCoreAdapters } from '../../packages/recipe-runner/src/adapters/core.js';
import { createStandardUiAdapters } from '../../packages/recipe-runner/src/adapters/ui.js';
import { createRecipeRunner } from '../../packages/recipe-runner/src/core/runner.js';
import { createCdpVideoRecorder } from '../../packages/recipe-runner/src/recording/cdp-video-recorder.js';
import {
  type CdpTargetInfo,
  CdpWebPage,
  createCdpWebUiTransport,
  sleep,
} from '../../packages/recipe-runner/src/runtime/cdp.js';

const source = fileURLToPath(new URL('../../', import.meta.url));
const chromePath =
  process.env.CHROME_PATH ??
  (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    : 'google-chrome');
export const SIZES = [
  { width: 1280, height: 860, mobile: false },
  { width: 375, height: 812, mobile: true },
];
const TABS = ['evidence', 'story', 'eval', 'comment'];

/** A small notes app whose Clear button never turns on, so one criterion passes and one fails. */
export const APP = `<!doctype html><meta charset="utf-8"><title>Pebblenote</title>
<style>body{font:20px system-ui;padding:32px;background:#f4f1ea}button,input{font:inherit;padding:8px}li{padding:6px}</style>
<h1>Pebblenote</h1><button id="add">New note</button> <input data-testid="search" placeholder="Search"> <button id="clear" disabled>Clear</button>
<ul id="notes"><li>Buy lamp oil</li></ul><p id="status">1 note</p>
<script>const status=document.getElementById('status'),add=document.getElementById('add'),notes=document.getElementById('notes');
add.onclick=()=>{const li=document.createElement('li');li.textContent='Untitled note';notes.append(li);status.textContent=notes.children.length+' notes'};</script>`;

export async function serve(
  respond: (url: string) => Promise<{ type: string; body: string | Buffer }>,
) {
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

export async function startChrome(
  profile: string,
): Promise<{ chrome: ChildProcess; port: number }> {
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
  try {
    return { chrome, port: await Promise.race([ready, exited]) };
  } catch (error) {
    // The caller never gets the process, so it ends here. Without a pid it never started.
    if (chrome.pid && chrome.exitCode === null && chrome.signalCode === null) {
      const gone = once(chrome, 'exit');
      chrome.kill();
      await gone;
    }
    throw error;
  }
}

export async function openPage(
  port: number,
): Promise<{ page: CdpWebPage; close(): Promise<void> }> {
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

export async function recordRun(port: number, appUrl: string, dir: string): Promise<string> {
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
type Inspection = Record<'overflow' | 'scripts' | 'forms' | 'images' | 'unloaded', number> &
  Record<'wide' | 'shown', string[]>;

export async function click(page: CdpWebPage, selector: string): Promise<void> {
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

export async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 10_000;
  let value = await read();
  while (!done(value) && Date.now() < deadline) {
    await sleep(50);
    value = await read();
  }
  return value;
}

/** Opens the page as one reader would and returns what is wrong with it. */
export async function readPage(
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
