// The waveform cases of prove-voice-composer.mjs, read from the pixels of its canvas.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

import { inPage, resize, until } from './sessions-proof-stack.mjs';
import { released } from './voice-proof-microphone.mjs';

const ID = (name) => `id('${name}')`;
const [MIC, STOP, CANCEL] = [
  'native-voice-dictate',
  'native-voice-stop',
  'native-voice-cancel',
].map(ID);
/** How far the bars move in a second, in pixels. */
const SPEED = 40;

/** Counts every drawing and every reading of the microphone from now on. */
const WATCH_WORK = `void (()=>{window.work={drawn:0,heard:0};
  const count=(proto,name,key)=>{const real=proto[name];proto[name]=function(...a){window.work[key]+=1;return real.apply(this,a);};};
  count(CanvasRenderingContext2D.prototype,'clearRect','drawn');
  count(AnalyserNode.prototype,'getFloatTimeDomainData','heard');})()`;

/** The drawn height of every column, and where the parts of the bar are. Null until it is drawn at its size. */
const READ = `const read=()=>{const c=${ID('native-voice-waveform')};if(!c||c.width!==c.clientWidth)return null;
  const {data}=c.getContext('2d').getImageData(0,0,c.width,c.height);
  const columns=Array.from({length:c.width},(_,x)=>{let n=0;for(let y=0;y<c.height;y+=1)if(data[(y*c.width+x)*4+3]>100)n+=1;return n;});
  const box=e=>{const {left,right,top,bottom}=e.getBoundingClientRect();return [left,right,top,bottom].map(Math.round);};
  const bar=${ID('native-voice-bar')};
  return {at:performance.now(),columns,tallest:Math.max(...columns),silent:text(${ID('native-voice-silent')}),
    boxes:{bar:box(bar),canvas:box(c),time:box(${ID('native-voice-timer')}),stop:box(${STOP}),cancel:box(${CANCEL})}};};`;

const look = (page) => page.evaluate(inPage(`${READ}return read();`));

/** Two looks 250 ms apart, which is less than the half second after which the sound repeats. */
const lookTwice = (page) =>
  page.evaluate(
    inPage(
      `${READ}const first=read();return new Promise(done=>setTimeout(()=>done([first,read()]),250));`,
    ),
  );

/** How far left the drawing moved between two looks. */
function movement([first, second]) {
  const difference = (shift) => {
    const size = first.columns.length - shift;
    let sum = 0;
    for (let x = 0; x < size; x += 1) sum += Math.abs(first.columns[x + shift] - second.columns[x]);
    return sum / size;
  };
  const shifts = Array.from({ length: 20 }, (_, shift) => shift);
  const moved = shifts.reduce((best, shift) =>
    difference(shift) < difference(best) ? shift : best,
  );
  return { moved, expected: ((second.at - first.at) * SPEED) / 1_000 };
}

async function animates(page, width) {
  await until(
    async () => {
      const { columns, tallest } = (await look(page)) ?? { columns: [] };
      // Half the width at 390 px, and at least two bursts at 1440 px.
      return tallest > 20 && columns.filter((n) => n > 5).length > 40;
    },
    `bars at ${width}px`,
    10_000,
  );
  const looks = await lookTwice(page);
  const { moved, expected } = movement(looks);
  // A busy page can sample late, which holds the bars back a little.
  assert.ok(moved >= 3 && moved <= expected + 4, `${width}px: moved ${moved} of ${expected} px`);
  const { boxes, tallest, silent } = looks[1];
  assert.equal(silent, '', 'sound is not silence');
  const [left, right] = boxes.canvas;
  assert.ok(right - left >= 100, `${width}px: the waveform is ${right - left} px wide`);
  assert.ok(left >= boxes.time[1] || boxes.canvas[2] >= boxes.time[3], 'beside the time');
  return { tallest, moved, expected: Math.round(expected), width: right - left };
}

/** Nothing draws or listens any more, and every stream and audio context is closed. */
async function idle(page, count, when) {
  await released(page, count, when);
  const before = await page.evaluate('({...window.work})');
  assert.ok(before.drawn > 0 && before.heard > 0);
  await delay(400);
  assert.deepEqual(await page.evaluate('({...window.work})'), before, `idle after ${when}`);
}

/** The contrast of the bars, and of the silence notice, with the bar behind them. */
const CONTRAST = `const lum=c=>{const [r,g,b]=c.match(/[\\d.]+/g).map(v=>{v/=255;return v<=.03928?v/12.92:((v+.055)/1.055)**2.4;});return .2126*r+.7152*g+.0722*b;};
  const back=lum(getComputedStyle(${ID('native-voice-bar')}).backgroundColor);
  return ['native-voice-waveform','native-voice-silent'].filter(id).map(n=>{const l=lum(getComputedStyle(id(n)).color);
    return Math.round(10*(Math.max(l,back)+.05)/(Math.min(l,back)+.05))/10;});`;

async function setMedia(page, { theme = 'dark', motion = 'no-preference' } = {}) {
  await page.session.call('Emulation.setEmulatedMedia', {
    features: [
      { name: 'prefers-color-scheme', value: theme },
      { name: 'prefers-reduced-motion', value: motion },
    ],
  });
  await page.evaluate(`void (document.documentElement.dataset.theme='${theme}')`);
}

async function record(drive) {
  await drive.reach((s) => s.mic && !s.mic.disabled, 'the microphone', 30_000);
  await drive.click(MIC);
  await drive.reach((s) => s.recording, 'a recording');
}

/** The recording bar draws the sound it hears, says when it hears none, and leaves nothing running. */
export async function waveform({ page, drive, hear }) {
  await page.evaluate('void (window.tracks.length=0,window.contexts.length=0)');
  await page.evaluate(WATCH_WORK);
  hear(0.5);
  await record(drive);
  const wide = await animates(page, 1440);
  await drive.shot('15-waveform');
  await setMedia(page, { theme: 'light' });
  const light = await drive.read(CONTRAST);
  await drive.shot('16-waveform-light');
  await resize(page, 390, 844, true);
  const narrow = await animates(page, 390);
  await drive.shot('17-waveform-light-390');
  await setMedia(page);
  const dark = await drive.read(CONTRAST);
  await drive.shot('18-waveform-390');
  for (const [ratio] of [light, dark]) assert.ok(ratio >= 3, `contrast ${ratio}`);

  // One level that grows and shrinks in its place, and no bars that move.
  await setMedia(page, { motion: 'reduce' });
  await until(async () => (await look(page)).tallest <= 4, 'no bars');
  const lengths = new Set();
  await until(async () => {
    const { columns, tallest } = await look(page);
    assert.ok(tallest <= 4, 'still no bars');
    const length = columns.filter((n) => n > 2).length;
    assert.ok(
      columns.slice(0, length).every((n) => n > 2),
      'it stays at the left',
    );
    return lengths.add(length).size > 2;
  }, 'a level without motion');
  await setMedia(page);
  await drive.click(STOP);
  await drive.reach((s) => !s.bar && !s.clips, 'the transcript');
  await idle(page, 1, 'Stop');

  hear(0);
  await resize(page, 1440, 900, false);
  await record(drive);
  const since = Date.now();
  const waiting = await until(() => look(page), 'the waveform');
  assert.equal(waiting.silent, '', 'silence takes time');
  const flat = await until(async () => {
    const now = await look(page);
    return now?.silent ? now : null;
  }, 'silence');
  const silentAfterMs = Date.now() - since;
  assert.ok(silentAfterMs > 1_500 && silentAfterMs < 4_000, `silence after ${silentAfterMs} ms`);
  assert.equal(flat.silent, 'No sound heard');
  assert.deepEqual([waiting.tallest, flat.tallest], [2, 2], 'a flat line');
  assert.deepEqual(flat.boxes, waiting.boxes, 'the notice moves nothing');
  const notice = await drive.read(CONTRAST);
  assert.ok(notice[1] >= 4.5, `notice contrast ${notice[1]}`);
  await drive.shot('19-waveform-silent');
  await resize(page, 390, 844, true);
  const flat390 = await until(async () => {
    const now = await look(page);
    return now && now.boxes.bar[1] <= 390 ? now : null;
  }, 'the narrow bar');
  assert.deepEqual([flat390.tallest, flat390.silent], [2, 'No sound heard']);
  await drive.shot('20-waveform-silent-390');
  await drive.click(CANCEL);
  await drive.reach((s) => !s.bar, 'a cancelled recording');
  await idle(page, 2, 'Cancel');

  // Leaving the chat removes the bar while it records.
  await resize(page, 1440, 900, false);
  await record(drive);
  await until(() => look(page), 'the waveform');
  await delay(600); // Some sound to keep.
  const { hash } = await drive.state();
  await page.evaluate(`void (location.hash='#config/settings?section=chat-composer')`);
  await idle(page, 3, 'leaving the chat');
  await page.evaluate(`void (location.hash=${JSON.stringify(hash)})`);
  await drive.reach((s) => s.clips, 'the kept recording', 30_000);
  const discard = async () => {
    await drive.click(ID('voice-clip-discard'));
    await drive.reach((s) => !s.clips, 'a discarded clip');
  };
  await discard();

  // The microphone goes away. Chrome's fake one cannot be unplugged, so its track is ended: the
  // recorder then stops by itself, as it does for a lost device.
  await record(drive);
  await until(() => look(page), 'the waveform');
  await delay(600);
  await page.evaluate('window.tracks.at(-1).stop()');
  await drive.reach((s) => !s.bar && s.clips, 'the recording that lost its microphone');
  await idle(page, 4, 'the lost microphone');
  await discard();
  hear(0.5);
  return { wide, narrow, light, dark, notice, silentAfterMs, motionless: lengths.size };
}

/**
 * A newer build has replaced this page's files: the waveform cannot load, and the reload that
 * otherwise follows would lose the recording. Needs a page that has not recorded yet.
 */
export async function staleBuild({ page, drive, spoken }) {
  const asked = [];
  const stop = page.session.on('Fetch.requestPaused', ({ requestId, request }) => {
    asked.push(new URL(request.url).pathname);
    const index = request.url.includes('index.html');
    const body = '<script type="module" src="/assets/index-NEWER123.js"></script>';
    void page.session.call('Fetch.fulfillRequest', {
      requestId,
      responseCode: index ? 200 : 404,
      responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
      body: Buffer.from(index ? body : '').toString('base64'),
    });
  });
  await page.session.call('Fetch.enable', {
    patterns: [{ urlPattern: '*voice-waveform*' }, { urlPattern: '*/index.html*' }],
  });
  await page.evaluate('window.recordedHere=true');
  await record(drive);
  const before = (await drive.state()).draft;
  await until(() => asked.some((url) => url.includes('voice-waveform')), 'the missing file');
  await delay(1_000);
  // Another file that goes missing meanwhile still fails for who asked for it.
  const fail = `window.dispatchEvent(new Event('vite:preloadError',{cancelable:true}))`;
  assert.equal(await page.evaluate(fail), true, 'the failure is not hidden');
  await delay(500);
  assert.equal(await page.evaluate('window.recordedHere'), true, 'the page was not reloaded');
  assert.equal(await look(page), null, 'no waveform');
  await drive.shot('21-no-waveform');
  await drive.click(STOP);
  await drive.reach((s) => s.draft === `${before} ${spoken}`.trim() && !s.clips, 'the transcript');
  // With nothing to lose, a missing file reloads the page as before.
  await page.evaluate(`void ${fail}`);
  const reloaded = () => page.evaluate('!window.recordedHere').catch(() => false);
  await until(reloaded, 'the reload after the recording');
  await page.session.call('Fetch.disable');
  stop();
  await drive.reach((s) => s.mic && !s.mic.disabled, 'the new page', 60_000);
  return asked;
}
