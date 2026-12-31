// Live canary of `/voice` with the recorders of this machine: `yarn test:voice-live` (about 10 s).
// Needs sox and ffmpeg. They read a generated clip, so it also runs on a host without a microphone.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Methods } from '@farmslot/protocol';

import type { GatewayConnection } from '../../gateway-client.js';
import {
  makeSession,
  makeSubscribeResult,
  startTrackedChatPiTui,
  VirtualTerminal,
  waitForScreen,
} from '../chat-pi-tui.test-support.js';

import { encodeWav, measurePcm } from './pcm.js';
import { type RecorderCommand, recorderCommands } from './recorder.js';
import {
  isAlive,
  sendTranscript,
  speechServer,
  type TestScope,
  tone,
  until,
} from './voice.test-support.js';

const REC_START = /● REC 0:01 \/ 1:05/u;

/** The production command of each recorder, its microphone replaced by a clip at normal speed. */
function reading(clip: string): Record<'sox' | 'ffmpeg', RecorderCommand> {
  const [rec, ffmpeg] = recorderCommands('darwin') as [RecorderCommand, RecorderCommand];
  const looped = ['-re', '-stream_loop', '-1', '-i', clip];
  const paced = `ffmpeg -loglevel error -nostdin ${looped.join(' ')} -flush_packets 1 -f s16le -`;
  const raw = ['-t', 'raw', '-r', '16000', '-c', '1', '-b', '16', '-e', 'signed-integer', '-L'];
  const output = rec.args.indexOf('-t');
  const input = ffmpeg.args.indexOf('-f');
  return {
    // `rec` is SoX with the default device as its input.
    sox: {
      bin: 'sox',
      args: [...rec.args.slice(0, output), ...raw, `|${paced}`, ...rec.args.slice(output)],
    },
    ffmpeg: {
      bin: 'ffmpeg',
      args: [...ffmpeg.args.slice(0, input), ...looped, ...ffmpeg.args.slice(input + 4)],
    },
  };
}

/** A private directory with one second of a tone in `clip.wav`. */
function clipDir(t: TestScope): string {
  const dir = mkdtempSync(join(tmpdir(), 'farmslot-voice-live-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'clip.wav'), encodeWav(tone(1_000)));
  return dir;
}

function childPids(): number[] {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' });
  return rows
    .split('\n')
    .map((row) => row.trim().split(/\s+/))
    .filter(
      ([, ppid, command]) => Number(ppid) === process.pid && /(sox|ffmpeg)$/.test(command ?? ''),
    )
    .map(([pid]) => Number(pid));
}

test('a clip travels from a real recorder over HTTP into the composer, and no process stays', async (t) => {
  const dir = clipDir(t);
  const clip = join(dir, 'clip.wav');
  const received = join(dir, 'received.wav');
  const { gatewayUrl, requests } = await speechServer(t, (res) =>
    sendTranscript(res, 'ship the voice canary'),
  );
  const session = makeSession();
  const connection: GatewayConnection = {
    call: async <T>(method: string) =>
      (method === Methods.NATIVE_SESSION_SUBSCRIBE ? makeSubscribeResult(session) : {}) as T,
    onEvent: () => () => undefined,
    onClose: () => () => undefined,
    currentCredentials: async () => ({ token: 'fsa_live' }),
    close: () => undefined,
  };
  // The recorders inherit this, so an audio file of theirs or ours would show up here.
  const temp = join(dir, 'temp');
  mkdirSync(temp);
  const { TMPDIR } = process.env;
  process.env.TMPDIR = temp;
  t.after(() => {
    if (TMPDIR === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = TMPDIR;
  });
  for (const [name, command] of Object.entries(reading(clip))) {
    const terminal = new VirtualTerminal(110, 24);
    const handle = startTrackedChatPiTui(t, {
      connection,
      gatewayUrl,
      initialSession: session,
      terminal,
      voiceRecorders: [command],
    });
    const record = async () => {
      terminal.send('\x1bv');
      await until(() => childPids().length === 1, `${name} to run`);
      return childPids()[0]!;
    };

    terminal.type('please');
    let pid = await record();
    const screen = await waitForScreen(handle, REC_START, 300);
    t.diagnostic(
      screen
        .split('\n')
        .find((line) => line.includes('● REC'))!
        .trim(),
    );
    terminal.send('\r');
    await waitForScreen(handle, /please ship the voice canary/u, 300);
    assert.equal(isAlive(pid), false);
    t.diagnostic(`${name}: transcript in the composer, pid ${pid} gone after stop`);

    pid = await record();
    terminal.send('\x1b');
    await until(() => !isAlive(pid), `${name} to end after cancel`);
    await waitForScreen(handle, /please ship the voice canary/u);
    t.diagnostic(`${name}: pid ${pid} gone after cancel, draft kept`);

    pid = await record();
    terminal.send('\x03');
    await handle.done;
    assert.equal(isAlive(pid), false);
    t.diagnostic(`${name}: pid ${pid} gone after Ctrl+C`);
    assert.deepEqual(childPids(), []);

    const wav = requests.at(-1)!.body;
    writeFileSync(received, wav);
    const probe = execFileSync('sox', ['--i', received], { encoding: 'utf8' });
    assert.match(probe, /Channels\s*: 1\n/u);
    assert.match(probe, /Sample Rate\s*: 16000\n/u);
    assert.match(probe, /16-bit Signed Integer PCM/u);
    assert.ok(measurePcm(wav.subarray(44)).rms > 0.01, 'the clip is audible in the upload');
  }
  assert.deepEqual(readdirSync(temp), [], 'no temporary audio file');
});

test('a recorder ends by itself when the TUI process is killed outright', async (t) => {
  const command = reading(join(clipDir(t), 'clip.wav')).sox;
  const source = `
    import { VoiceRecorder } from ${JSON.stringify(fileURLToPath(new URL('./recorder.ts', import.meta.url)))};
    const recorder = new VoiceRecorder([${JSON.stringify(command)}], () => console.log('audio'));
    await recorder.finished;`;
  const parent = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => parent.kill('SIGKILL'));
  await new Promise((resolve) => parent.stdout.once('data', resolve));
  const recorder = Number(
    execFileSync('pgrep', ['-P', String(parent.pid)], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .at(-1),
  );
  assert.equal(isAlive(recorder), true);
  parent.kill('SIGKILL');
  await until(() => !isAlive(recorder), 'the recorder to end');
  t.diagnostic(`recorder ${recorder} gone after SIGKILL of its parent ${parent.pid}`);
});
