// The fake microphone of prove-voice-composer.mjs, and a watch on what the page opens with it.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { until } from './sessions-proof-stack.mjs';

/** What the fake microphones hear. Chrome reads it again each time one opens. */
export function fakeMicrophone(directory) {
  const heardFile = path.join(directory, 'heard.wav');
  const hear = (amplitude) => {
    const [rate, count] = [48_000, 96_000];
    const wav = Buffer.alloc(44 + count * 2);
    wav.write('RIFF', 0);
    wav.writeUInt32LE(36 + count * 2, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(rate, 24);
    wav.writeUInt32LE(rate * 2, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(count * 2, 40);
    // Bursts, as speech is: noise suppression removes a steady tone.
    for (let i = 0; i < count; i += 1) {
      const loud = i % 24_000 < 9_600 ? amplitude : 0;
      wav.writeInt16LE(
        Math.round(loud * 32_767 * Math.sin((2 * Math.PI * 440 * i) / rate)),
        44 + i * 2,
      );
    }
    writeFileSync(heardFile, wav);
  };
  return { heardFile, hear };
}

/**
 * Every stream, and every audio context that listens to one, from now on, to see that each is
 * released. The app's notification sound opens contexts of its own.
 */
export const WATCH_OPEN = `void (()=>{const m=navigator.mediaDevices,open=m.getUserMedia.bind(m),Context=window.AudioContext;
  window.tracks=[];window.contexts=[];window.played=[];
  m.getUserMedia=async(c)=>{const s=await open(c);window.tracks.push(...s.getTracks());return s;};
  window.AudioContext=class extends Context{createMediaStreamSource(s){window.contexts.push(this);return super.createMediaStreamSource(s);}};
  const play=HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play=function(){this.addEventListener('ended',()=>window.played.push(this.currentTime||this.duration));return play.call(this);};})()`;
const OPEN = `({tracks:window.tracks.map(t=>t.readyState),contexts:window.contexts.map(c=>c.state)})`;

/** All that was opened, `count` of each, is closed again. */
export async function released(page, count, when) {
  const closed = await until(async () => {
    const { tracks, contexts } = await page.evaluate(OPEN);
    return tracks.every((s) => s === 'ended') && contexts.every((s) => s === 'closed')
      ? { tracks: tracks.length, contexts: contexts.length }
      : null;
  }, `a released microphone after ${when}`);
  assert.deepEqual(closed, { tracks: count, contexts: count }, when);
}
