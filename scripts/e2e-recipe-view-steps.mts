#!/usr/bin/env tsx
// `farmslot recipe view` proof: a recorded browser run opens in headless Chrome, and real clicks
// and keys use its bookmarks, step buttons, step picker and subtitle at a desktop and a phone size.
// Needs Google Chrome (CHROME_PATH).
// RECIPE_VIEW_URL reads a page that is already served instead of recording a run.
// FARMSLOT_EVIDENCE_PROOF_DIR keeps screenshots.
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { serveRunEvidence } from '../packages/recipe-cli/src/harness/commands/view.js';

import {
  APP,
  click,
  openPage,
  recordRun,
  serve,
  startChrome,
  until,
} from './lib/evidence-review-proof.mjs';

const SIZES = [
  { width: 1440, height: 900, mobile: false },
  { width: 390, height: 844, mobile: true },
];

interface PlayerState {
  ready: boolean;
  ms: number;
  paused: boolean;
  controls: boolean;
  marks: { trace: string; label: string; failed: boolean; active: boolean }[];
  subtitle: { trace: string; text: string; failed: boolean } | null;
  /** The subtitle sits in the picture, and both fit the screen with the bookmarks. */
  fits: boolean;
  overflow: number;
  /** The recording covers a section below it. */
  covers: boolean;
  choices: string[];
}

const STATE = `(() => {
  const figure = document.querySelector('figure[data-step-player]');
  if (!figure) return null;
  const video = figure.querySelector('video');
  const subtitle = figure.querySelector('.step-subtitle');
  const box = (element) => element.getBoundingClientRect();
  const stage = box(figure.querySelector('.stage'));
  const over = box(subtitle);
  return {
    ready: video.readyState >= 2 && !video.seeking,
    ms: video.currentTime * 1000,
    paused: video.paused,
    controls: video.controls,
    marks: [...figure.querySelectorAll('.step-mark')].map((mark) => ({
      trace: mark.dataset.traceIndex,
      label: mark.title,
      failed: mark.classList.contains('failed'),
      active: mark.getAttribute('aria-current') === 'step',
    })),
    subtitle: subtitle.hidden ? null : {
      trace: subtitle.dataset.traceIndex,
      text: subtitle.textContent,
      failed: subtitle.classList.contains('failed'),
    },
    fits: stage.top >= -1 && box(figure.querySelector('.step-marks')).bottom <= innerHeight + 1 &&
      (subtitle.hidden || (over.top >= stage.top && over.bottom <= stage.bottom &&
        over.left >= stage.left && over.right <= stage.right)),
    overflow: document.documentElement.scrollWidth - innerWidth,
    covers: [...document.querySelectorAll('main > :not(.player)')].some((section) => {
      const other = box(section);
      return other.height && other.left < stage.right && other.right > stage.left &&
        other.top < box(figure).bottom && other.bottom > stage.top;
    }),
    choices: [...figure.querySelectorAll('[data-player=picker]:not([hidden]) button')]
      .map((choice) => choice.dataset.traceIndex),
  };
})()`;

/** A bookmark whose middle is under a neighbour, and the bookmark with the most room. */
const MARKS = `(() => {
  const marks = [...document.querySelectorAll('.step-mark')];
  marks[0].scrollIntoView({ block: 'center' });
  const at = marks.map((mark) => mark.getBoundingClientRect().left);
  const room = (n) => Math.min(n ? at[n] - at[n - 1] : 99, n < at.length - 1 ? at[n + 1] - at[n] : 99);
  const covered = marks.find((mark) => {
    const box = mark.getBoundingClientRect();
    const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return top !== mark && top?.classList.contains('step-mark');
  });
  const order = marks.map((_, n) => n).sort((a, b) => room(b) - room(a));
  return { roomiest: marks[order[0]].dataset.traceIndex, covered: covered?.dataset.traceIndex ?? null };
})()`;

async function proveSize(port: number, url: string, size: (typeof SIZES)[number], keep?: string) {
  const problems: string[] = [];
  const { page, close } = await openPage(port);
  const { session } = page;
  const name = `${size.width}x${size.height}`;
  const reach = async (what: string, done: (state: PlayerState) => boolean) => {
    const state = await until(
      () => page.evaluate<PlayerState | null>(STATE),
      (value) => value !== null && done(value),
    );
    assert.ok(state && done(state), `${name}: ${what}: ${JSON.stringify(state)}`);
    return state;
  };
  const mark = (trace: string) => `.step-mark[data-trace-index="${trace}"]`;
  const button = (part: string) => `[data-player=${part}]`;
  const shoot = async (label: string) => {
    if (!keep) return;
    const shot = await session.call<{ data: string }>('Page.captureScreenshot', { format: 'png' });
    await writeFile(path.join(keep, `${name}-${label}.png`), Buffer.from(shot.data, 'base64'));
  };
  /** Scroll the player to the top, where the whole of it has to fit. */
  const fits = async (what: string) => {
    await page.evaluate(`document.querySelector('.player').scrollIntoView({ block: 'start' })`);
    return reach(
      `${what} fits the screen`,
      (state) => state.fits && state.overflow <= 0 && !state.covers,
    );
  };
  try {
    session.on('Runtime.consoleAPICalled', (event) => problems.push(`console ${event.type}`));
    session.on('Runtime.exceptionThrown', (event) => problems.push(JSON.stringify(event)));
    session.on('Log.entryAdded', (event) => {
      const entry = event.entry as { level: string; text: string; url?: string };
      if (entry.level === 'error' || entry.level === 'warning')
        problems.push(`${entry.text} ${entry.url ?? ''}`);
    });
    await Promise.all([session.call('Log.enable'), session.call('Page.enable')]);
    await session.call('Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: 1 });
    await session.call('Page.navigate', { url });
    const loaded = await reach('the recording and its steps', (s) => s.ready && s.marks.length > 1);
    assert.equal(loaded.controls, false, 'one set of controls');

    const { roomiest, covered } = await page.evaluate<{
      roomiest: string;
      covered: string | null;
    }>(MARKS);
    await click(page, mark(roomiest));
    const jumped = await reach(
      'a bookmark click seeks',
      (s) => s.ready && s.subtitle?.trace === roomiest,
    );
    const clicked = jumped.marks.find((entry) => entry.trace === roomiest)!;
    assert.ok(clicked.active && jumped.paused, 'the bookmark is marked, playback stays paused');
    const spoken = jumped.subtitle!.text.replace(/^\S+ \S+ | \d+\/\d+$/gu, '');
    assert.ok(clicked.label.startsWith(spoken), `${clicked.label} / ${spoken}`);
    await fits('the player with its subtitle');
    await shoot('bookmark');
    await page.evaluate('scrollTo(0, document.body.scrollHeight)');
    await reach('the sections below stay readable', (s) => !s.covers);

    const last = jumped.marks.at(-1)!.trace === roomiest;
    await click(page, button(last ? 'previous' : 'next'));
    const moved = await reach(
      'a step button moves',
      (s) => s.ready && (last ? s.ms < jumped.ms - 1 : s.ms > jumped.ms + 1),
    );
    assert.notEqual(moved.subtitle?.text, jumped.subtitle?.text, 'the subtitle follows');
    await click(page, button(last ? 'next' : 'previous'));
    await reach('the other step button returns', (s) => s.ready && s.subtitle?.trace === roomiest);

    if (covered) {
      const point = await page.evaluate<{ x: number; y: number }>(
        `(() => { const box = document.querySelector('${mark(covered)}').getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`,
      );
      for (const type of ['mousePressed', 'mouseReleased'])
        await session.call('Input.dispatchMouseEvent', {
          type,
          ...point,
          button: 'left',
          clickCount: 1,
        });
      const asked = await reach('a crowded spot lists its steps', (s) =>
        s.choices.includes(covered),
      );
      assert.ok(asked.choices.length > 1);
      await shoot('picker');
      await click(page, `[data-player=picker] [data-trace-index="${covered}"]`);
      await reach(
        'choosing a step seeks and closes the list',
        (s) =>
          s.ready && !s.choices.length && Boolean(s.marks.find((m) => m.trace === covered)?.active),
      );
    }

    const failed = jumped.marks.find((entry) => entry.failed);
    if (failed) {
      await page.evaluate(`document.querySelector('${mark(failed.trace)}').click()`);
      const seen = await reach(
        'the failed step',
        (s) => s.ready && s.subtitle?.trace === failed.trace,
      );
      assert.ok(seen.subtitle!.failed && seen.subtitle!.text.startsWith('✗ Fail'));
      await shoot('failed');
    }

    // From the first step, Space on Play runs the recording into a later one.
    await page.evaluate(`document.querySelector('.step-mark').click()`);
    const first = await reach('the first step', (s) => s.ready && s.marks[0]!.active);
    await page.evaluate(`document.querySelector('${button('play')}').focus()`);
    const space = { key: ' ', code: 'Space', windowsVirtualKeyCode: 32 };
    await session.call('Input.dispatchKeyEvent', { type: 'keyDown', text: ' ', ...space });
    await session.call('Input.dispatchKeyEvent', { type: 'keyUp', ...space });
    await reach('Space on Play plays', (s) => s.ms > first.ms + 200);
    if (first.marks.length > 1) {
      const second = first.ms + 5_000;
      await reach(
        'the subtitle follows playback',
        (s) => s.subtitle?.trace !== first.subtitle?.trace || s.ms > second,
      );
    }
    if (!(await reach('the clock', () => true)).paused) await click(page, button('play'));
    await reach('paused', (s) => s.paused);

    await click(page, button('subtitles'));
    await reach('the subtitle hides', (s) => !s.subtitle && s.marks.length > 1);
    await click(page, button('subtitles'));
    await reach('the subtitle returns', (s) => Boolean(s.subtitle));
    assert.deepEqual(problems, [], `${name}: console and page errors`);
    return { size: name, steps: loaded.marks.length, covered, failed: failed?.trace ?? null };
  } finally {
    await close();
  }
}

const started = Date.now();
const root = await mkdtemp(path.join(tmpdir(), 'recipe-view-proof-'));
const keep = process.env.FARMSLOT_EVIDENCE_PROOF_DIR;
if (keep) await mkdir(keep, { recursive: true });
const closers: (() => unknown)[] = [];
let chrome: ChildProcess | undefined;
try {
  const browser = await startChrome(await mkdtemp(path.join(root, 'chrome-')));
  chrome = browser.chrome;
  let url = process.env.RECIPE_VIEW_URL;
  if (!url) {
    const app = await serve(async () => ({ type: 'text/html', body: APP }));
    closers.push(() => app.server.close());
    const run = await recordRun(browser.port, `${app.url}/`, path.join(root, 'run-1'));
    const viewer = await serveRunEvidence({ dir: run });
    closers.push(() => viewer.close());
    ({ url } = viewer);
  }
  // One page at a time: Chrome pauses video in a page that another one covers.
  const results = [];
  for (const size of SIZES) results.push(await proveSize(browser.port, url, size, keep));
  if (!process.env.RECIPE_VIEW_URL)
    assert.ok(
      results.some((result) => result.covered) && results.every((result) => result.failed),
      `The recorded run has crowded and failed steps: ${JSON.stringify(results)}`,
    );
  console.log(JSON.stringify({ pass: true, results, seconds: (Date.now() - started) / 1000 }));
} finally {
  for (const close of closers) await close();
  if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
    const gone = once(chrome, 'exit');
    chrome.kill();
    await gone;
  }
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
