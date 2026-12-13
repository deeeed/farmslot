#!/usr/bin/env tsx
// Live proof that a gateway brings its own native host back after it went away: after a clean
// stop, after a kill, and when the gateway itself starts without one. A home that never had a
// host gets none, and a validation stack starts none. Real gateway, supervisor and host processes
// on an isolated home; no session is started, so no provider is called.
//
// Run: yarn tsx scripts/runner-validation/gateway/native-host-respawn.mts [evidence-dir]
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  cleanupOnExit,
  type IsolatedStackParts,
  linkCheckout,
  startIsolatedStack,
  startReaper,
  stopProcess,
  writeJson as json,
} from '../lib/isolated-stack.mjs';
import {
  nativeHostBack,
  type NativeHostProcesses,
  nativeHostStopped,
  runningNativeHost,
} from '../lib/native-host-process.mjs';
import { NativeSessionClient } from '../../../packages/agent-runtime/src/native/client.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const evidence = path.resolve(root, process.argv[2] ?? `temp/native-host-respawn/${Date.now()}`);
await mkdir(evidence, { recursive: true });
const fixture = await realpath(await mkdtemp(path.join(tmpdir(), 'native-host-respawn-')));
const native = path.join(fixture, 'native');
// No key, profile or provider choice of the operator's reaches the gateway.
const inherited = ['PATH', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR'];
const env: NodeJS.ProcessEnv = {
  ...Object.fromEntries(inherited.map((name) => [name, process.env[name]])),
  HOME: path.join(fixture, 'user-home'),
  COPILOT_PROVIDER: 'codex-lb',
  YARN_INJECT_ENVIRONMENT_FILES: path.join(fixture, 'no-yarn-env?'),
};
const gatewayEnv = {
  FARMSLOT_NATIVE_STATE_DIR: native,
  FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'test-automation',
  // The keeper leaves a home alone on a validation stack, which may share the operator's.
  FARMSLOT_DISABLE_ORCHESTRATION: '0',
};

const runningHost = () => runningNativeHost(native);
const back = (previous: NativeHostProcesses, from: number) =>
  nativeHostBack(native, previous, from);

const reaper = startReaper();
// Removing the home also stops a host left in it.
reaper.path(fixture);
const parts: IsolatedStackParts = {};
const cleanupErrors: unknown[] = [];
const cleanup = cleanupOnExit(async () => {
  const attempt = async (step: () => Promise<unknown>) => {
    try {
      await step();
    } catch (error) {
      cleanupErrors.push(error);
    }
  };
  parts.connection?.close();
  // The gateway first: it would bring the host back.
  await attempt(() => stopProcess(parts.gateway));
  await attempt(async () => {
    const host = runningHost();
    if (!host) return;
    process.kill(host.supervisor, 'SIGTERM');
    await nativeHostStopped(host);
  });
  await attempt(() =>
    rm(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
  );
  reaper.done();
});

let failure: unknown;
const result: Record<string, unknown> = { evidence };
try {
  await linkCheckout(root, fixture, 'Isolated native host respawn fixture');
  await mkdir(env.HOME!, { recursive: true });
  const stack = { root, evidence, env, fixture, reaper, gatewayEnv };
  const { connection: gw } = await startIsolatedStack(stack, parts);
  /** Whether the gateway can read its own sessions; it waits for a host that is coming back. */
  const readable = () =>
    gw.call('native.session.list', { executionNodeId: 'local' }).then(
      () => true,
      (error: Error) => error.message,
    );

  // More than one check of the keeper.
  await delay(20_000);
  result.neverHadOne = existsSync(path.join(native, 'host.json')) ? 'started' : 'none';
  assert.equal(result.neverHadOne, 'none', 'a home that never had a host gets none');

  await new NativeSessionClient(native).warm();
  const first = runningHost();
  assert(first, 'the first host runs');
  result.readableBefore = await readable();
  // The gateway watches a home from its first check after the home exists.
  await delay(16_000);

  let from = Date.now();
  process.kill(first.supervisor, 'SIGTERM');
  await nativeHostStopped(first);
  // The new process first: a read would make the gateway look for a lost host.
  const second = await back(first, from);
  result.afterCleanStop = second;
  assert(second.seconds < 10, 'a clean stop is noticed by the watch, not by the next check');
  result.readableAfter = await readable();

  from = Date.now();
  process.kill(second.supervisor, 'SIGKILL');
  process.kill(second.host, 'SIGKILL');
  result.readableWhileGone = await readable();
  const third = await back(second, from);
  result.afterKill = third;
  result.readableAfterKill = await readable();

  // While the gateway is down its host goes away. A validation stack on that home starts none;
  // the gateway's own start does.
  const restart = async (name: string, disableOrchestration: '0' | '1') => {
    parts.connection?.close();
    await stopProcess(parts.gateway);
    const log = path.join(evidence, name);
    await mkdir(log, { recursive: true });
    const started = Date.now();
    await startIsolatedStack(
      {
        ...stack,
        evidence: log,
        gatewayEnv: { ...gatewayEnv, FARMSLOT_DISABLE_ORCHESTRATION: disableOrchestration },
      },
      parts,
    );
    return started;
  };
  parts.connection?.close();
  await stopProcess(parts.gateway);
  process.kill(third.supervisor, 'SIGTERM');
  await nativeHostStopped(third);
  await restart('validation-stack', '1');
  await delay(20_000);
  result.validationStack = existsSync(path.join(native, 'host.json')) ? 'started' : 'none';
  assert.equal(result.validationStack, 'none', 'a validation stack starts no host');
  result.afterGatewayStart = await back(third, await restart('restarted', '0'));

  assert.equal(result.readableBefore, true);
  assert.equal(result.readableWhileGone, true, 'a read waits for the next host');
  assert.equal(result.readableAfter, true);
  assert.equal(result.readableAfterKill, true);
  result.pass = true;
} catch (error) {
  failure = error;
  result.failure = String(error);
} finally {
  await cleanup();
  await json(path.join(evidence, 'result.json'), result);
  if (cleanupErrors.length > 0)
    failure = new AggregateError(
      [...(failure ? [failure] : []), ...cleanupErrors],
      'Cleanup failed',
    );
}
console.log(JSON.stringify(result));
if (failure) throw failure;
