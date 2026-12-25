// A host with a real child runner, whose disk fails one flush. It prints what happened.
import assert from 'node:assert/strict';
import fs, { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

import { setup, until } from '../durability.test-support.js';
import { NativeSessionManager } from '../manager.js';
import { alive } from '../storage.js';

const SESSION = '11111111-1111-4111-8111-111111111111';

/** An ACP runner that streams text, starts a child, or ends its turn when a file asks it to. */
const agy = `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('1.5.30'); process.exit(0); }
const fs = require('node:fs');
const sessionId = '${SESSION}';
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n');
const asked = (name) => fs.existsSync(name) && (fs.unlinkSync(name), true);
fs.writeFileSync('runner', String(process.pid));
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize')
    return send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: 'oauth-personal' }] } });
  if (method === 'session/new')
    return send({ id, result: { sessionId, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } } });
  if (method !== 'session/prompt') return method && send({ id, result: {} });
  const text = () => send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'streamed' } } } });
  text();
  setInterval(() => {
    if (fs.existsSync('stream')) text();
    if (asked('spawn')) require('node:child_process').spawn('sleep', ['60'], { stdio: 'ignore' });
    if (asked('end-turn')) send({ id, result: { stopReason: 'end_turn' } });
  }, 20);
});
`;

const fixture = setup();
const { cwd, root } = fixture;
const manager = new NativeSessionManager(root);
const ask = (name: string) => writeFileSync(join(cwd, name), '');
const eio = () => Object.assign(new Error('EIO'), { code: 'EIO' });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function start(): Promise<{ id: string; runner: number }> {
  writeFileSync(join(cwd, 'agy'), agy);
  chmodSync(join(cwd, 'agy'), 0o700);
  const { id } = await manager.create('owner', { runner: 'antigravity', cwd });
  await manager.send('owner', id, 'first', 'first');
  return { id, runner: Number(readFileSync(join(cwd, 'runner'), 'utf8')) };
}

/** The disk fails the flush of the list that adds the runner's child, and then works. */
async function failedProcessList(withText: boolean): Promise<void> {
  const { id, runner } = await start();
  if (withText) ask('stream');
  await pause(100);
  const { writeFileSync: write, fsyncSync } = fs;
  const handles = await fileHandles();
  const { sync } = handles;
  let armed = false;
  let failed = false;
  fs.writeFileSync = ((file: number, data: string) => {
    armed = !failed && /"processes(Added)?":/.test(String(data));
    write(file, data);
  }) as typeof write;
  fs.fsyncSync = (fd) => {
    if (!armed) return fsyncSync(fd);
    armed = false;
    failed = true;
    throw eio();
  };
  handles.sync = function (this: typeof handles) {
    if (!armed) return sync.call(this);
    armed = false;
    failed = true;
    return Promise.reject(eio());
  };
  syncBuiltinESMExports();
  ask('spawn');
  await until(() => failed);
  // This waits for several later censuses, which see the same processes.
  await until(() => !alive(runner));
  // Nothing is left to stop. The failed census leaves the cleanup itself unconfirmed, and a session
  // that lost streamed text too refuses the close first.
  await assert.rejects(
    manager.close('owner', id),
    withText ? /EIO|census failed|cleanup is unconfirmed/ : /census failed|cleanup is unconfirmed/,
  );
  assert.ok(!alive(runner));
  console.log('runner stopped');
}

async function fileHandles() {
  const probe = await open(import.meta.filename);
  await probe.close();
  return Object.getPrototypeOf(probe) as typeof probe;
}

async function failedText(): Promise<string> {
  const handles = await fileHandles();
  const { sync } = handles;
  let failed = false;
  handles.sync = () => {
    handles.sync = sync;
    failed = true;
    return Promise.reject(eio());
  };
  const { id } = await start();
  await until(() => failed);
  await pause(50);
  return id;
}

// A host that a failure ends leaves nothing behind either.
process.on('exit', () => {
  const pid = Number(readFileSync(join(cwd, 'runner'), 'utf8'));
  if (alive(pid)) process.kill(pid, 'SIGKILL');
  fixture.restore();
});
const scenario = process.argv[2]!;
if (scenario === 'resume') {
  await failedText();
  await manager.create('owner', { runner: 'antigravity', cwd, resumeSessionId: SESSION }).then(
    () => console.log('resumed'),
    (error: unknown) => console.log(`resume refused: ${String(error)}`),
  );
} else if (scenario === 'turn-end') {
  await failedText();
  ask('end-turn');
  await until(() => !existsSync(join(cwd, 'end-turn')));
  await pause(500);
  console.log('survived');
} else await failedProcessList(scenario === 'process-with-text');
process.exit(0);
