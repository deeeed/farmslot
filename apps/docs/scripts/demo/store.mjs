// App Store and Google Play stills of Companion on the demo farm. DEMO_SIMULATOR names an
// iPhone 17 Pro Max or a 13-inch iPad called "Farmslot demo", or an emulator called "farmslot-demo".
// For the App Store, start the farm with DEMO_STORE=apple.
// `adb shell wm size 1600x2560` turns that emulator into a tablet. Each still is framed under a caption.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { temporary } from '../../../command-center/scripts/lib/sessions-proof-stack.mjs';

import { isAndroid, openLink, pair, still } from './pair.mjs';
import { resize } from './web.mjs';

const fastlane = fileURLToPath(new URL('../../../companion/fastlane/', import.meta.url));
const node = ({ id }) => `#native?sessionId=${id}&executionNodeId=local`;

const SCREENS = [
  ['01_home', 'See what needs you', () => '#home'],
  ['02_approve', 'Approve from anywhere', ({ android }) => node(android)],
  ['03_chat', 'Drive agents by text or voice', ({ lead }) => node(lead)],
  ['04_runs', 'Follow every run', () => '#runs'],
  // Last, because the board stays open over any screen after it.
  ['05_proof', 'Check proof, not promises', () => '#drops?drop=speaker-colors-board'],
];

/** Where a still goes and the size its store wants. Apple takes the raw size, Play 9:16. */
function listing(name, width, height) {
  if (!isAndroid) {
    const device = width > 1500 ? 'ipad_13' : 'iphone_69';
    return { file: `screenshots/en-US/${name}_${device}.png`, width, height };
  }
  const [folder, device] =
    width > 1500 ? ['tenInchScreenshots', 'tablet'] : ['phoneScreenshots', 'phone'];
  const file = `play-metadata/en-US/images/${folder}/${name}_${device}.png`;
  return { file, width, height: Math.round((width * 16) / 9) };
}

/** The screen under its caption. */
const framed = (raw, caption, width, height) => `<!doctype html><style>
  body{margin:0;width:${width}px;height:${height}px;overflow:hidden;background:#0b1020;
    color:#fff;font:700 ${Math.round(width * 0.072)}px/1.12 -apple-system,sans-serif;text-align:center}
  p{margin:${Math.round(height * 0.05)}px ${Math.round(width * 0.06)}px 0;height:${Math.round(height * 0.1)}px;
    display:flex;align-items:center;justify-content:center;text-wrap:balance}
  img{display:block;margin:${Math.round(height * 0.03)}px auto 0;
    max-width:${Math.round(width * 0.8)}px;max-height:${Math.round(height * 0.8)}px;
    border-radius:${Math.round(width * (width > 1500 ? 0.02 : 0.06))}px;outline:${Math.round(width * 0.008)}px solid #2b3350}
</style><p>${caption}</p><img src="data:image/png;base64,${raw.toString('base64')}">`;

export async function capture(ctx) {
  const { sessions, page, log } = ctx;
  if (!isAndroid && process.env.DEMO_STORE !== 'apple')
    throw new Error('App Store stills need a farm started with DEMO_STORE=apple');
  await pair(ctx);
  for (const [name, caption, route] of SCREENS) {
    openLink(`farmslot://view/${route(sessions)}`);
    await delay(6000);
    const raw = path.join(temporary, `${name}.png`);
    still(raw);
    const image = readFileSync(raw);
    const target = listing(name, image.readUInt32BE(16), image.readUInt32BE(20));
    await resize(page, target.width, target.height, 1);
    const { frameTree } = await page.session.call('Page.getFrameTree');
    await page.session.call('Page.setDocumentContent', {
      frameId: frameTree.frame.id,
      html: framed(image, caption, target.width, target.height),
    });
    await delay(1000);
    const { data } = await page.session.call('Page.captureScreenshot', { format: 'png' });
    const file = path.join(fastlane, target.file);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, Buffer.from(data, 'base64'));
    log('store still', target.file);
  }
}
