// Records the speaker-colors recipe on a running AudioLab web app, then stills its evidence page.
// Start Chrome with --remote-debugging-port, open /two-speakers as its only page and pass the
// port as DEMO_APP_CDP. Chrome needs --window-size=1280,800, and --use-angle=metal to draw the waveform.
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { CdpWebPage, listCdpTargets } from '@farmslot/recipe-runner/runtime/cdp';

const port = Number(process.env.DEMO_APP_CDP);
const at = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const root = at('../../../../../');
const cli = path.join(root, 'packages/cli/bin/farmslot.mjs');
const scratch = mkdtempSync(path.join(os.tmpdir(), 'replay-'));
const run = path.join(scratch, 'speaker-colors');
const pages = async () =>
  (await listCdpTargets('127.0.0.1', port)).filter(({ type }) => type === 'page');

let viewer;
try {
  const [app] = await pages();
  const recipe = [
    ...['recipe', 'run', at('speaker-colors.recipe.json')],
    ...['--projects-dir', at('../'), '--project', 'speaker-colors', '--target', root],
    ...['--cdp-port', String(port), '--page-id', app.id, '--heal', 'off'],
    ...['--record-video', 'full-run', '--artifacts-dir', run],
  ];
  execFileSync(process.execPath, [cli, ...recipe], { cwd: root, stdio: 'inherit' });
  copyFileSync(
    path.join(run, 'videos/recipe-run.mp4'),
    at('../../../static/videos/demos/replay.mp4'),
  );

  // The landing page jumps to a step by its time in the clip.
  const timeline = readFileSync(path.join(run, 'videos/recipe-run.mp4.timeline.json'), 'utf8');
  const steps = JSON.parse(timeline).markers.map(({ nodeId, startRangeMs, endRangeMs }) => [
    nodeId,
    { from: Math.round(startRangeMs[1]) / 1000, to: Math.round(endRangeMs[1]) / 1000 },
  ]);
  writeFileSync(
    at('../../../src/data/replay-steps.json'),
    `${JSON.stringify(Object.fromEntries(steps), null, 2)}\n`,
  );

  viewer = spawn(process.execPath, [cli, 'recipe', 'view', run], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const [line] = await once(viewer.stdout, 'data');
  const url = String(line).match(/http:\S+/)[0];
  const created = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
  const { id } = await created.json();
  const page = await CdpWebPage.connectToTarget((await pages()).find((entry) => entry.id === id));
  const { session } = page;
  await session.call('Emulation.setDeviceMetricsOverride', {
    ...{ width: 1280, height: 1190, deviceScaleFactor: 2, mobile: false },
  });
  await session.call('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value: 'dark' }],
  });
  await page.navigate(`${url}#story`);
  await delay(2000);
  await page.clickText('Look at the pauses between the bars');
  // Well into the step while it plays: a paused player covers the caption with its controls.
  await page.evaluate(`new Promise((resolve) => {
    const video = document.querySelector('.player video');
    const from = video.currentTime;
    const timer = setInterval(() => {
      if (video.currentTime < from + 0.9) return;
      clearInterval(timer);
      resolve();
    }, 20);
  })`);
  const clip = await page.evaluate(`(() => {
    const { x, width } = document.querySelector('main').getBoundingClientRect();
    const { y, height } = document.querySelector('.player').getBoundingClientRect();
    return { x, y: y - 8, width, height: height + 16, scale: 1 };
  })()`);
  const { data } = await session.call('Page.captureScreenshot', { format: 'png', clip });
  writeFileSync(at('../../../static/img/demos/replay.png'), Buffer.from(data, 'base64'));
  await session.call('Page.close');
} finally {
  viewer?.kill();
  rmSync(scratch, { recursive: true, force: true });
}
