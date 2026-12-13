#!/usr/bin/env tsx
// Live proof that a node brings its own native host back after it went away: after a clean stop
// and after a kill, with the gateway reading the node's sessions again each time, and that a
// stopped node leaves a stopped host alone. Real gateway, node, supervisor and host processes on an
// isolated fixture; no session is started, so no provider is called.
//
// Run: node --import tsx scripts/runner-validation/gateway/node-native-host-respawn.mts [evidence-dir]
import assert from 'node:assert/strict';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { PIPE_PROJECT, projectPacks, SEED, slotCli } from '../canary/fixtures.mjs';
import { cleanupOnExit, poll, startReaper } from '../lib/isolated-stack.mjs';
import {
  nativeHostBack,
  type NativeHostProcesses,
  nativeHostStopped,
  runningNativeHost,
} from '../lib/native-host-process.mjs';
import { startRemoteNodeStack } from '../lib/remote-node-stack.mjs';

const root = process.cwd();
const evidence = path.resolve(process.argv[2] ?? `temp/node-native-host-respawn/${Date.now()}`);
await mkdir(evidence, { recursive: true });
const log = async (event: string, detail?: Record<string, unknown>) => {
  await appendFile(path.join(evidence, 'proof.jsonl'), JSON.stringify({ event, ...detail }) + '\n');
  console.log(event, detail ? JSON.stringify(detail) : '');
};

const reaper = startReaper();
let stopStack: (() => Promise<string[]>) | undefined;
const result: Record<string, unknown> = { pass: false };
const cleanup = cleanupOnExit(async () => {
  const errors = (await stopStack?.()) ?? [];
  if (!errors.length) reaper.done();
  result.cleanupErrors = errors;
  await writeFile(path.join(evidence, 'result.json'), JSON.stringify(result, null, 2));
});

const machine = 'respawn-node';

try {
  const slotId = `${PIPE_PROJECT}-1`;
  const stack = await startRemoteNodeStack({
    root,
    evidence,
    machine,
    slots: [slotId],
    projects: (holds) => projectPacks(holds).filter((pack) => pack.name === PIPE_PROJECT),
    seeds: { [PIPE_PROJECT]: SEED },
    slotFiles: slotCli(root),
    cliSnapshots: path.join(evidence, 'cli-snapshots'),
    ownerTag: 'node-host-respawn',
    reaper,
    onCleanup: (stop) => {
      stopStack = stop;
    },
    log,
  });
  const native = path.join(stack.fixture, 'node-home/native-sessions/nodes', machine);
  /** The gateway's read of the node's sessions; it waits for a host that is coming back. */
  const readable = () =>
    stack.call('native.session.list', { executionNodeId: machine }).then(
      () => true as const,
      (error: Error) => error.message,
    );
  const untilReadable = () =>
    poll(
      'the node sessions to be readable',
      async () => (await readable()) === true || undefined,
      30_000,
    );
  /** Waits for another host than `previous`, then for the gateway to read it. */
  const back = async (previous: NativeHostProcesses, from: number) => {
    const host = await nativeHostBack(native, previous, from);
    await untilReadable();
    return host;
  };

  const first = await poll(
    'the node to start its host',
    async () => runningNativeHost(native),
    30_000,
  );
  await untilReadable();

  let from = Date.now();
  process.kill(first.supervisor, 'SIGTERM');
  await nativeHostStopped(first);
  // The new process first: a read would make the node look for a lost host.
  const second = await back(first, from);
  result.afterCleanStop = second;
  await log('back after a clean stop', { ...second });

  from = Date.now();
  process.kill(second.supervisor, 'SIGKILL');
  process.kill(second.host, 'SIGKILL');
  result.readableWhileGone = await readable();
  assert.equal(result.readableWhileGone, true, 'a read waits for the next host');
  const third = await back(second, from);
  result.afterKill = third;
  await log('back after a kill', { ...third });

  // The node is down: its host goes away and nothing brings it back until the node starts.
  await stack.restartNode(async () => {
    process.kill(third.supervisor, 'SIGTERM');
    await nativeHostStopped(third);
    await delay(20_000);
    result.whileNodeDown = runningNativeHost(native) ? 'started' : 'none';
    assert.equal(result.whileNodeDown, 'none', 'a stopped node starts no host');
  });
  result.afterNodeStart = await back(third, Date.now());
  result.pass = true;
} catch (error) {
  result.failure = String(error);
  throw error;
} finally {
  await cleanup();
  console.log(JSON.stringify(result));
}
assert.deepEqual(result.cleanupErrors, []);
