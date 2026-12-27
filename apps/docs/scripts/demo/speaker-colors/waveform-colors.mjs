// Reads the color of every bar a user sees, from one captured row of the waveform on the running
// page, and compares it with who speaks at that moment. Prints each bar that differs.
import { execFileSync } from 'node:child_process';

import { CdpWebPage, listCdpTargets } from '@farmslot/recipe-runner/runtime/cdp';

const EXPECTED = { purple: 0x6d4aff, orange: 0xf97316, gray: 0x49454f };
// The sample: eight turns of 16 bars. Each ends with three silent ones, and the guest pauses once.
const BARS = 128;
const expected = (bar) => {
  if (bar % 16 >= 13 || (bar >= 58 && bar < 64)) return 'gray';
  return Math.floor(bar / 16) % 2 ? 'orange' : 'purple';
};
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
const pixels = row.length / 3;
/** The color that fills most of a bar, so its edges and the playhead do not count. */
function colorOf(bar) {
  const counts = new Map();
  for (let x = Math.ceil((bar * pixels) / BARS); x < ((bar + 1) * pixels) / BARS; x += 1) {
    const color = name([...row.subarray(x * 3, x * 3 + 3)]);
    counts.set(color, (counts.get(color) ?? 0) + 1);
  }
  return [...counts].sort(([, a], [, b]) => b - a)[0][0];
}
const wrong = { speech: [], silence: [] };
for (let bar = 0; bar < BARS; bar += 1) {
  const color = colorOf(bar);
  if (color !== expected(bar))
    wrong[expected(bar) === 'gray' ? 'silence' : 'speech'].push(`${bar} is ${color}`);
}
console.log(`speech: ${wrong.speech.join(', ') || 'purple and orange in turn'}`);
console.log(`silence: ${wrong.silence.join(', ') || 'gray in every pause'}`);
const right = !wrong.speech.length && !wrong.silence.length;
console.log(`bars: ${right ? 'all' : 'not all'} as expected`);
process.exit(0);
