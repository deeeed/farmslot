// Live canary for native session analytics, run explicitly because it boots a real native host
// and spends one cheap model turn: gateway routing and auth, a real `claude` native chat session,
// one turn, close, and the `kind: 'session'` record in the `analytics.query` cost rollup.
// Usage: TSX_TSCONFIG_PATH=tsconfig.json node --import tsx --test src/runs/analytics-session.rpc.live.ts
// Optional: FARMSLOT_ANALYTICS_CANARY_RUNNER / _MODEL, and _SINK to append into a sandbox sink.
process.env.NODE_TEST_CONTEXT = '1';

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { type AnalyticsQueryResult, Methods, type NativeSessionInfo } from '@farmslot/protocol';

const home = mkdtempSync(path.join(tmpdir(), 'analytics-session-live-'));
const nativeRoot = path.join(home, 'native');
Object.assign(process.env, {
  FARMSLOT_HOME: home,
  FARMSLOT_NATIVE_STATE_DIR: nativeRoot,
  FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'alice',
  FARMSLOT_RUNS_DIR: path.join(home, 'runs'),
  // A sandbox sink can be named to keep the real record for a UI proof.
  FARMSLOT_ANALYTICS_DIR:
    process.env.FARMSLOT_ANALYTICS_CANARY_SINK ?? path.join(home, 'analytics'),
  FARMSLOT_POOL_DIR: path.join(home, 'pool'),
  FARMSLOT_DISABLE_ORCHESTRATION: '1',
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
  GATEWAY_HOST: '127.0.0.1',
});
const runner = process.env.FARMSLOT_ANALYTICS_CANARY_RUNNER ?? 'claude';
const model = process.env.FARMSLOT_ANALYTICS_CANARY_MODEL ?? 'claude-haiku-5-5';

const { createGatewayAuthRuntime, initializeGatewayIdentity } = await import('../security/auth.js');
const { createWebSocketServer, resetServerGlobalsForTests } = await import('../server.js');
const { setSessionLinksDirForTests } = await import('../native-control/session-links.js');
const { GatewayClient } = await import('../../../../packages/cli/src/gateway-client.js');

setSessionLinksDirForTests(path.join(home, 'links'));
const runtime = createGatewayAuthRuntime({ FARMSLOT_HOME: home });
initializeGatewayIdentity(runtime, { host: '127.0.0.1' });
runtime.writer.createPrincipal(
  { type: 'person', displayName: 'alice' },
  [{ role: 'admin', scope: { kind: 'global' } }],
  'alice',
);
const grant = await runtime.writer.exchangePersonCredential(
  runtime.writer.issueCredential('alice', 'analytics canary').secret,
  { deviceName: 'analytics canary', deviceKind: 'cli' },
);
const server = createServer();
const wss = createWebSocketServer(server, runtime);
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
assert.ok(address && typeof address !== 'string');
const client = new GatewayClient({
  url: `ws://127.0.0.1:${address.port}`,
  timeout: 120_000,
  credential: { token: grant.accessToken },
});
const call = <T>(method: string, params: unknown) => client.call(method, params) as Promise<T>;

after(async () => {
  for (const connection of wss.clients) connection.terminate();
  await new Promise<void>((resolve) => wss.close(() => resolve()));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  resetServerGlobalsForTests();
  setSessionLinksDirForTests(undefined);
  // The supervisor and host carry this unique root in argv; stop exactly those processes.
  const pids = (spawnSync('pgrep', ['-f', nativeRoot], { encoding: 'utf8' }).stdout ?? '')
    .split('\n')
    .filter(Boolean)
    .map(Number);
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch (error) {
      // Already exited between pgrep and kill: nothing left to stop.
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
    }
  }
  rmSync(home, { recursive: true, force: true });
});

async function poll<T>(read: () => Promise<T | undefined>, what: string): Promise<T> {
  const deadline = Date.now() + 180_000;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    assert.ok(Date.now() < deadline, `Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

test('a closed native chat session lands in the cost rollup with its usage and project', async () => {
  const started = Date.now();
  const { session } = await call<{ session: NativeSessionInfo }>(Methods.NATIVE_SESSION_CREATE, {
    runner,
    model,
    cwd: home,
    name: 'analytics canary',
    workLinks: { project: 'lane48-canary' },
  });
  await call(Methods.NATIVE_SESSION_SEND, {
    sessionId: session.id,
    commandId: `analytics-canary-${Date.now()}`,
    text: 'Reply with the single word OK and nothing else.',
  });
  const measured = await poll(async () => {
    const read = await call<{ session: NativeSessionInfo }>(Methods.NATIVE_SESSION_READ, {
      sessionId: session.id,
      limit: 1,
    });
    const live = read.session.liveUsage;
    return live?.totalTokens && read.session.state === 'idle' ? read.session : undefined;
  }, 'a completed turn with usage');
  await call(Methods.NATIVE_SESSION_CLOSE, { sessionId: session.id });

  const top = await poll(async () => {
    const result = await call<AnalyticsQueryResult>(Methods.ANALYTICS_QUERY, {
      window: '24h',
      include: ['cost'],
    });
    return result.cost?.topRuns.find((row) => row.runId === `session:${session.id}`);
  }, 'the session analytics record');
  assert.equal(top.kind, 'session');
  assert.equal(top.project, 'lane48-canary');
  assert.equal(top.totalTokens, measured.liveUsage?.totalTokens);
  assert.ok(top.totalTokens > 0);
  assert.equal(top.slices[0]?.role, 'chat');
  assert.equal(top.slices[0]?.billing, 'subscription');
  console.log(
    `[analytics canary] ${runner}/${model} session ${session.id}: tokens=${top.totalTokens} value=$${top.valueUsd.toFixed(4)} unpriced=${top.unpricedReceipts} in ${Date.now() - started}ms`,
  );
});
