import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { NativeSessionClient } from './client.js';
import { NativeHostKeeper } from './host-keeper.js';
import { nativeHostPresence } from './host-presence.js';
import type { HostIdentity } from './ipc.js';
import { processStartIdentity } from './storage.js';

type Answer = (socket: Socket, supervisor: ChildProcess) => void;

/** A home whose host is `answer` behind a real socket, with a real process as its supervisor. */
function home(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'lost-read-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'lock'));
  let requests = 0;
  const start = async (name: string, answer: Answer) => {
    const supervisor = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
    t.after(() => supervisor.kill('SIGKILL'));
    await once(supervisor, 'spawn');
    const socket = join(root, name);
    const server = createServer({ allowHalfOpen: true }, (peer) => {
      requests += 1;
      peer.resume();
      peer.on('end', () => answer(peer, supervisor));
    });
    t.after(() => server.close());
    server.listen(socket);
    await once(server, 'listening');
    const write = (file: string, value: unknown) =>
      writeFileSync(join(root, file), JSON.stringify(value), { mode: 0o600 });
    const pid = supervisor.pid;
    assert.ok(pid);
    write('lock/owner.json', { pid, identity: processStartIdentity(pid) });
    write('ready.json', { pid });
    write('host.json', {
      pid,
      socket,
      token: name,
      conversationStreaming: 1,
    });
  };
  return { root, start, requests: () => requests };
}

/** A socket file that a killed process left: it exists and refuses connections. */
async function refusingSocket(t: test.TestContext, root: string): Promise<string> {
  const socket = join(root, 'refusing');
  const script = 'require("net").createServer().listen(process.argv[1], () => console.log(1))';
  const child = spawn(process.execPath, ['-e', script, socket], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => child.kill('SIGKILL'));
  await once(child.stdout, 'data');
  child.kill('SIGKILL');
  await once(child, 'exit');
  return socket;
}

/** Ends the connection with no reply, as a killed host does; its process goes a moment later. */
const dies: Answer = (socket, supervisor) => {
  socket.end();
  setTimeout(() => supervisor.kill('SIGKILL'), 100);
};
const session: Answer = (socket) => socket.end(JSON.stringify({ value: { id: 'kept' } }));

test('a read whose host dies before replying is answered by the next host', async (t) => {
  const { root, start, requests } = home(t);
  const client = new NativeSessionClient(root);
  let restored = 0;
  client.whenRestored = async () => {
    restored += 1;
    await start('second', session);
  };
  await start('first', dies);
  assert.equal((await client.inspect('owner', 'kept')).id, 'kept');
  assert.deepEqual([restored, requests()], [1, 2]);
});

test('a read is not sent again to a host that still runs, nor a command to any', async (t) => {
  const { root, start, requests } = home(t);
  const client = new NativeSessionClient(root);
  client.whenRestored = () => assert.fail('waited for another host');
  await start('running', (socket) => socket.end());
  await assert.rejects(client.inspect('owner', 'kept'), { code: 'NATIVE_HOST_REPLY_UNKNOWN' });
  assert.equal(requests(), 1);
  // It may be ending: once its PID is another process's, a kept confirmation would be wrong.
  assert.equal(client.confirmed.size, 0, 'the next check asks again whose PID it is');
  await start('dying', dies);
  await assert.rejects(client.interrupt('owner', 'kept'), { code: 'NATIVE_HOST_REPLY_UNKNOWN' });
  assert.equal(requests(), 2);
});

test('a request that cannot connect makes the keeper replace a host whose PID was reused', async (t) => {
  const { root, start } = home(t);
  const client = new NativeSessionClient(root);
  await start('first', session);
  // A killed host whose PID went to this process: its files and its confirmation are unchanged.
  const reused = { pid: process.pid, identity: 'Thu Jan  1 00:00:00 1970' };
  client.confirmed.add(`${reused.pid}:${reused.identity}`);
  writeFileSync(join(root, 'lock', 'owner.json'), JSON.stringify(reused));
  const host = JSON.parse(readFileSync(join(root, 'host.json'), 'utf8')) as HostIdentity;
  const socket = await refusingSocket(t, root);
  writeFileSync(join(root, 'host.json'), JSON.stringify({ ...host, pid: reused.pid, socket }));
  writeFileSync(join(root, 'host.log'), '');
  t.mock.method(client, 'warm', () => start('second', session));
  const keeper = new NativeHostKeeper(client, { onLog: () => {} });
  t.after(() => keeper.stop());
  keeper.start();
  await keeper.check();
  assert.equal(nativeHostPresence(root, client.confirmed), 'running', 'nothing has asked yet');
  await assert.rejects(client.interrupt('owner', 'kept'), { code: 'ECONNREFUSED' });
  assert.equal(nativeHostPresence(root, client.confirmed), 'gone');
  client.confirmed.add(`${reused.pid}:${reused.identity}`);
  assert.equal((await client.inspect('owner', 'kept')).id, 'kept');
});
