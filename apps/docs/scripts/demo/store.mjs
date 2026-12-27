// App Store and Google Play stills of Companion on the demo farm. DEMO_SIMULATOR names an
// iPhone 17 Pro Max or a 13-inch iPad called "Farmslot demo". Each still is framed under a caption.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { temporary } from '../../../command-center/scripts/lib/sessions-proof-stack.mjs';

import { pair, simctl } from './pair.mjs';
import { resize } from './web.mjs';

const out = fileURLToPath(
  new URL('../../../companion/fastlane/screenshots/en-US/', import.meta.url),
);
const node = ({ id }) => `#native?sessionId=${id}&executionNodeId=local`;

const SCREENS = [
  ['01_home', 'See what needs you', () => '#home'],
  ['02_approve', 'Approve from your phone', ({ android }) => node(android)],
  ['03_proof', 'Check proof, not promises', () => '#drops?drop=speaker-colors-board'],
  ['04_chat', 'Drive agents by text or voice', ({ lead }) => node(lead)],
  ['05_fleet', 'Watch every machine and slot', () => '#fleet'],
];

/** The screen under its caption, at the exact size of the raw still, so the store accepts it. */
const framed = (raw, caption, width, height) => `<!doctype html><style>
  body{margin:0;width:${width}px;height:${height}px;overflow:hidden;background:#0b1020;
    color:#fff;font:700 ${Math.round(width * 0.072)}px/1.12 -apple-system,sans-serif;text-align:center}
  p{margin:${Math.round(height * 0.05)}px ${Math.round(width * 0.06)}px 0;height:${Math.round(height * 0.1)}px;
    display:flex;align-items:center;justify-content:center;text-wrap:balance}
  img{display:block;margin:${Math.round(height * 0.03)}px auto 0;width:${Math.round(width * 0.8)}px;
    border-radius:${Math.round(width * 0.06)}px;outline:${Math.round(width * 0.008)}px solid #2b3350}
</style><p>${caption}</p><img src="data:image/png;base64,${raw.toString('base64')}">`;

export async function capture(ctx) {
  const { sessions, page, log } = ctx;
  await pair(ctx);
  mkdirSync(out, { recursive: true });
  for (const [name, caption, route] of SCREENS) {
    simctl('openurl', `farmslot://view/${route(sessions)}`);
    await delay(6000);
    const file = path.join(temporary, `${name}.png`);
    simctl('io', 'screenshot', file);
    const raw = readFileSync(file);
    const [width, height] = [raw.readUInt32BE(16), raw.readUInt32BE(20)];
    const device = width > 1500 ? 'ipad_13' : 'iphone_69';
    await resize(page, width, height, 1);
    const { frameTree } = await page.session.call('Page.getFrameTree');
    await page.session.call('Page.setDocumentContent', {
      frameId: frameTree.frame.id,
      html: framed(raw, caption, width, height),
    });
    await delay(1000);
    const { data } = await page.session.call('Page.captureScreenshot', { format: 'png' });
    writeFileSync(path.join(out, `${name}_${device}.png`), Buffer.from(data, 'base64'));
    log('store still', `${name} ${device}`);
  }
}
