// A host whose disk fails one flush. It prints `survived` once its session works again.
import assert from 'node:assert/strict';
import fs, { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

import { allEvents, setup, until } from '../durability.test-support.js';
import { NativeSessionManager } from '../manager.js';

/** An ACP runner that streams, and ends its turn once the test allows it. */
const agy = `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('1.5.30'); process.exit(0); }
const fs = require('node:fs');
const sessionId = '11111111-1111-4111-8111-111111111111';
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize')
    return send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: 'oauth-personal' }] } });
  if (method === 'session/new')
    return send({ id, result: { sessionId, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } } });
  if (method !== 'session/prompt') return method && send({ id, result: {} });
  send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'streamed' } } } });
  const poll = setInterval(() => {
    if (!fs.existsSync('end-turn')) return;
    clearInterval(poll);
    send({ id, result: { stopReason: 'end_turn' } });
  }, 5);
});
`;

const fixture = setup();
const { cwd, root } = fixture;
const manager = new NativeSessionManager(root);
const idle = (id: string) => until(() => manager.inspect('owner', id).state === 'idle');

/** The disk fails the flush of the queued message's `command.submitted`, and then works. */
async function failedSubmission(): Promise<string> {
  const { id } = await manager.create('owner', { runner: 'codex', cwd });
  await manager.send('owner', id, 'first', 'first');
  assert.equal((await manager.send('owner', id, 'second', 'second')).queued, true);
  const { writeFileSync: write, fsyncSync } = fs;
  let armed = false;
  let failed = false;
  fs.writeFileSync = ((file: number, data: string) => {
    armed = !failed && String(data).includes('"type":"command.submitted"');
    write(file, data);
  }) as typeof write;
  fs.fsyncSync = (fd) => {
    if (!armed) return fsyncSync(fd);
    armed = false;
    failed = true;
    throw Object.assign(new Error('EIO: one flush'), { code: 'EIO' });
  };
  syncBuiltinESMExports();
  await until(() => allEvents(manager, id).some((event) => event.text?.includes('EIO')));
  return id;
}

/** The disk fails the background flush of streamed text; then the runner ends its turn. */
async function failedBackgroundFlush(): Promise<string> {
  writeFileSync(join(cwd, 'agy'), agy);
  chmodSync(join(cwd, 'agy'), 0o700);
  const probe = await open(import.meta.filename);
  await probe.close();
  const handles = Object.getPrototypeOf(probe) as typeof probe;
  const { sync } = handles;
  let failed = false;
  handles.sync = () => {
    failed = true;
    handles.sync = sync;
    return Promise.reject(Object.assign(new Error('EIO: one flush'), { code: 'EIO' }));
  };
  const { id } = await manager.create('owner', { runner: 'antigravity', cwd });
  await manager.send('owner', id, 'first', 'first');
  await until(() => failed);
  writeFileSync(join(cwd, 'end-turn'), '');
  await idle(id);
  const types = allEvents(manager, id).map((event) => event.type);
  assert.ok(types.includes('text.delta') && types.includes('turn.completed'), String(types));
  assert.ok(!types.includes('error'));
  await manager.send('owner', id, 'again', 'again');
  await idle(id);
  return id;
}

try {
  const id = await (process.argv[2] === 'submission'
    ? failedSubmission()
    : failedBackgroundFlush());
  // An unhandled rejection or a late timer would end the process by now.
  await new Promise((resolve) => setTimeout(resolve, 300));
  await manager.close('owner', id);
  assert.ok(existsSync(join(root, `${id}.journal`)));
  console.log('survived');
} finally {
  fixture.restore();
}
