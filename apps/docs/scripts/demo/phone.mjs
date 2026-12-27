// Companion captures from the simulator named by DEMO_SIMULATOR, once it joined the demo gateway.
// Taps go through idb by accessibility label; the clip approves the waiting command.
import { execFileSync, spawn } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { temporary } from '../../../command-center/scripts/lib/sessions-proof-stack.mjs';

import { COMMAND, find, idb, pair, showsDemoChat, simctl } from './pair.mjs';
import { demos, videos } from './web.mjs';

export async function capture(ctx) {
  const { pace, state, sessions, until, log } = ctx;
  await pair(ctx);
  const tap = async (label) => {
    const { x, y, width, height } = await until(() => find(label), `${label} on the phone`);
    idb('tap', String(Math.round(x + width / 2)), String(Math.round(y + height / 2)));
  };
  const shot = async (name) => {
    await delay(2500);
    simctl('io', 'screenshot', path.join(demos, `${name}.png`));
    log('still', name);
  };
  const launch = async () => {
    if (!(await showsDemoChat(ctx))) throw new Error('The phone does not show the demo farm');
    simctl('openurl', 'farmslot://view/#home');
    await tap(/^Home, tab/);
  };

  await launch();
  await shot('phone-home');
  await tap(/^Sessions, tab/);
  await shot('phone-sessions');
  await tap(/^Lead,/);
  await shot('phone-chat');

  await launch();
  simctl('openurl', 'farmslot://view/#drops?drop=speaker-colors-board');
  await delay(4000);
  await shot('phone-proof');

  await launch();
  await delay(2500);
  pace(900);
  const recording = path.join(temporary, 'phone.mov');
  const recorder = spawn('xcrun', [
    ...['simctl', 'io', process.env.DEMO_SIMULATOR],
    ...['recordVideo', '--codec', 'h264', '--force', recording],
  ]);
  const stopped = new Promise((resolve) => recorder.once('exit', resolve));
  try {
    await delay(2000);
    await tap(/^Open chat/);
    await until(() => find(COMMAND), 'the command from the script');
    await until(() => find(/^Approve$/), 'the approval');
    await delay(1800);
    simctl('io', 'screenshot', path.join(demos, 'phone-approve.png'));
    if ((await state(sessions.android)) !== 'waiting')
      throw new Error('The demo chat no longer waits for this approval');
    await tap(/^Approve$/);
    const idle = async () => (await state(sessions.android)) === 'idle';
    await until(idle, 'the Android lane finished', 60_000);
    await delay(2500);
  } finally {
    recorder.kill('SIGINT');
    await stopped;
    pace(250);
  }
  execFileSync('ffmpeg', [
    ...['-loglevel', 'error', '-y', '-ss', '1.2', '-i', recording],
    ...['-vf', 'fps=30,scale=720:-2:flags=lanczos,format=yuv420p', '-an'],
    ...['-c:v', 'libx264', '-crf', '24', '-preset', 'slow', '-movflags', '+faststart'],
    path.join(videos, 'phone-approve.mp4'),
  ]);
  log('clip', 'phone-approve');
}
