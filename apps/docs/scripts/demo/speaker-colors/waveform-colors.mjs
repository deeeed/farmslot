// Names the bar colors a user sees, from one captured row of the waveform on the running page.
// A color far from all expected ones prints as hex, so a wrong color fails the recipe.
import { execFileSync } from 'node:child_process';

import { CdpWebPage, listCdpTargets } from '@farmslot/recipe-runner/runtime/cdp';

const EXPECTED = { purple: 0x6d4aff, orange: 0xf97316, gray: 0x49454f };
const MINIMUM = 40; // Pixels: ignores bar edges and the playhead.
const channels = (color) => [color >> 16, (color >> 8) & 255, color & 255];
const name = (rgb) =>
  Object.keys(EXPECTED).find((key) =>
    channels(EXPECTED[key]).every((value, i) => Math.abs(value - rgb[i]) <= 24),
  ) ?? `#${Buffer.from(rgb).toString('hex')}`;

const target = (await listCdpTargets('127.0.0.1', Number(process.env.RECIPE_CDP_PORT))).find(
  ({ id }) => id === process.env.RECIPE_CDP_PAGE_ID,
);
const page = await CdpWebPage.connectToTarget(target);
const { x, y, width } = await page.evaluate(
  `(()=>{const b=document.querySelector('[data-testid="audio-ui-two-speakers-canvas"]').getBoundingClientRect();return {x:b.x,y:b.y+b.height/2,width:b.width}})()`,
);
// The whole page, cropped afterwards: a clipped capture would flash through the recording.
const { data } = await page.session.call('Page.captureScreenshot', { format: 'png' });
const crop = `crop=${Math.floor(width)}:1:${Math.ceil(x)}:${Math.round(y)}`;
const row = execFileSync(
  'ffmpeg',
  ['-v', 'error', '-i', '-', '-vf', crop, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
  { input: Buffer.from(data, 'base64') },
);
const counts = new Map();
for (let i = 0; i < row.length; i += 3) {
  const color = name([...row.subarray(i, i + 3)]);
  counts.set(color, (counts.get(color) ?? 0) + 1);
}
const seen = [...counts].filter(([, count]) => count >= MINIMUM).map(([color]) => color);
console.log(
  `bars: ${seen
    .filter((color) => color !== 'gray')
    .sort()
    .join(' and ')}`,
);
console.log(`silence: ${seen.includes('gray') ? 'gray' : 'missing'}`);
process.exit(0);
