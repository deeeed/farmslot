// The Command Center clip: a message to the lead, which passes it to another lane.
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { open, temporary } from '../../../command-center/scripts/lib/sessions-proof-stack.mjs';

import { FOLLOW_UP } from './story.mjs';
import { button, chat, resize, videos } from './web.mjs';

/** Keeps every painted frame with its time, then encodes them at 30 frames a second. */
async function record(page, name, play) {
  const directory = path.join(temporary, `clip-${name}`);
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory);
  const frames = [];
  const off = page.session.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    const file = path.join(directory, `${String(frames.length).padStart(5, '0')}.jpg`);
    writeFileSync(file, Buffer.from(data, 'base64'));
    frames.push({ file, at: metadata.timestamp });
    void page.session.call('Page.screencastFrameAck', { sessionId });
  });
  await page.session.call('Page.startScreencast', { format: 'jpeg', quality: 95 });
  await play();
  const end = Date.now() / 1000;
  await page.session.call('Page.stopScreencast');
  off();
  const list = frames.map(
    ({ file, at }, index) =>
      `file '${file}'\nduration ${Math.max(0.001, (frames[index + 1]?.at ?? end) - at)}\n`,
  );
  writeFileSync(path.join(directory, 'list'), `${list.join('')}file '${frames.at(-1).file}'\n`);
  execFileSync('ffmpeg', [
    ...['-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0'],
    ...['-i', path.join(directory, 'list')],
    ...['-vf', 'fps=30,scale=1600:-2:flags=lanczos,format=yuv420p'],
    ...['-c:v', 'libx264', '-crf', '24', '-preset', 'slow', '-movflags', '+faststart'],
    path.join(videos, `${name}.mp4`),
  ]);
}

export async function capture({ page, drive, sessions, pace, state, until, log }) {
  await resize(page, 1280, 860);
  await open({ page }, chat(sessions.lead));
  await delay(2500);
  pace(900);
  await record(page, 'steer', async () => {
    await delay(700);
    await drive.click("id('native-message')");
    for (const character of FOLLOW_UP.ask) {
      await page.session.call('Input.insertText', { text: character });
      await delay(38);
    }
    await delay(400);
    await drive.click(button('Send'));
    await until(async () => (await state(sessions.lead)) === 'running', 'the turn');
    await until(async () => (await state(sessions.lead)) === 'idle', 'the answer', 60_000);
    await delay(1500);
  });
  pace(250);
  log('clip', 'steer');
}
