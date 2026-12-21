// Live-tier WebSocket canary for ADR-079 links, run explicitly because it boots a cold native
// host: gateway routing, authentication, a local native host on a fake runner fixture, run
// creation, and PR publication readback.
process.env.NODE_TEST_CONTEXT = '1';

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { setup, stopNativeStack } from '@farmslot/agent-runtime/native/durability.test-support';
import {
  Methods,
  type NativeSessionInfo,
  type NativeSessionLinksUpdateResult,
  type NativeSessionSearchResult,
  type Run,
} from '@farmslot/protocol';

const native = setup();
const home = mkdtempSync(path.join(tmpdir(), 'session-links-rpc-'));
for (const file of ['TASK.md', 'CHECKLIST.md']) writeFileSync(path.join(home, file), '# Canary\n');
Object.assign(process.env, {
  FARMSLOT_HOME: home,
  FARMSLOT_NATIVE_STATE_DIR: native.root,
  FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'alice',
  FARMSLOT_RUNS_DIR: path.join(home, 'runs'),
  FARMSLOT_DISABLE_ORCHESTRATION: '1',
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
  GATEWAY_HOST: '127.0.0.1',
});
const { createGatewayAuthRuntime, initializeGatewayIdentity } = await import('../security/auth.js');
const { createWebSocketServer, resetServerGlobalsForTests } = await import('../server.js');
const { recordRunPRPublication } = await import('../integrations/pr-linkage.js');
const { setSessionLinksDirForTests } = await import('./session-links.js');
const { GatewayClient } = await import('../../../../packages/cli/src/gateway-client.js');

setSessionLinksDirForTests(path.join(home, 'links'));
const runtime = createGatewayAuthRuntime({ FARMSLOT_HOME: home });
initializeGatewayIdentity(runtime, { host: '127.0.0.1' });
const admin = [{ role: 'admin' as const, scope: { kind: 'global' as const } }];
const person = async (id: string, roles: typeof admin | []) => {
  runtime.writer.createPrincipal({ type: 'person', displayName: id }, roles, id);
  const credential = runtime.writer.issueCredential(id, `${id} canary`);
  const grant = await runtime.writer.exchangePersonCredential(credential.secret, {
    deviceName: `${id} canary`,
    deviceKind: 'cli',
  });
  return grant.accessToken;
};
const aliceToken = await person('alice', admin);
const malloryToken = await person('mallory', []);
const server = createServer();
const wss = createWebSocketServer(server, runtime);
after(async () => {
  for (const client of wss.clients) client.terminate();
  await new Promise<void>((resolve) => wss.close(() => resolve()));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  resetServerGlobalsForTests();
  setSessionLinksDirForTests(undefined);
  await stopNativeStack(native);
  rmSync(home, { recursive: true, force: true });
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
assert.ok(address && typeof address !== 'string');
const connect = (token: string) =>
  new GatewayClient({
    url: `ws://127.0.0.1:${address.port}`,
    timeout: 10_000,
    credential: { token },
  });
const alice = connect(aliceToken);
const mallory = connect(malloryToken);
const call = <T>(client: ReturnType<typeof connect>, method: string, params: unknown) =>
  client.call(method, params) as Promise<T>;
const create = (params: Record<string, unknown>) =>
  call<{ session: NativeSessionInfo }>(alice, Methods.NATIVE_SESSION_CREATE, {
    runner: 'codex',
    cwd: native.cwd,
    ...params,
  });
// The first launch boots the native supervisor and host from TS source; keep it out of the canary.
const parent = (await create({})).session;

test('links ride the real gateway: hierarchy, edits, owner scope, and run to PR', async () => {
  await assert.rejects(
    create({ hierarchy: { parentSessionId: '44444444-4444-4444-8444-444444444444' } }),
    /Unknown parent session/,
  );
  const child = (
    await create({
      hierarchy: { parentSessionId: parent.id, spawnedBy: 'lane', laneLabel: 'canary' },
      workLinks: { tickets: [{ tracker: 'jira', key: 'MANUAL-248' }] },
    })
  ).session;
  assert.equal(child.hierarchy?.parentSessionId, parent.id);
  assert.equal(child.workLinks?.tickets[0]?.key, 'MANUAL-248');

  const updated = await call<NativeSessionLinksUpdateResult>(
    alice,
    Methods.NATIVE_SESSION_LINKS_UPDATE,
    { sessionId: child.id, add: { prs: [{ repo: 'deeeed/farmslot', number: 3027 }] } },
  );
  assert.deepEqual(
    updated.workLinks.prs.map((pr) => [pr.number, pr.source]),
    [[3027, 'manual']],
  );
  // A person with no native authority is refused before any link is touched.
  await assert.rejects(
    call(mallory, Methods.NATIVE_SESSION_LINKS_UPDATE, {
      sessionId: child.id,
      add: { tickets: [{ tracker: 'jira', key: 'SPOOF-1' }] },
    }),
    /authority/,
  );

  const claim = { sessionId: child.id, executionNodeId: 'local' };
  const { run } = await call<{ run: Run }>(alice, Methods.RUN_CREATE, {
    flowType: 'dev',
    project: 'canary',
    ticketOrPr: 'CANARY-1',
    taskFile: path.join(home, 'TASK.md'),
    branch: 'feat/canary',
    nativeSession: claim,
  });
  await recordRunPRPublication(run.id, 'deeeed/farmslot', 3100);

  const read = async () =>
    (
      await call<{ session: NativeSessionInfo }>(alice, Methods.NATIVE_SESSION_READ, {
        sessionId: child.id,
        limit: 1,
      })
    ).session.workLinks;
  const links = await read();
  assert.deepEqual(links?.runIds, [run.id]);
  assert.deepEqual(
    links?.prs.map((pr) => [pr.number, pr.role ?? null, pr.source]),
    [
      [3027, null, 'manual'],
      [3100, 'created', 'auto'],
    ],
  );

  // Dismissing the auto PR keeps it out even when the publication hook fires again.
  await call(alice, Methods.NATIVE_SESSION_LINKS_UPDATE, {
    sessionId: child.id,
    remove: { prs: [{ repo: 'deeeed/farmslot', number: 3100 }] },
  });
  await recordRunPRPublication(run.id, 'deeeed/farmslot', 3100);
  assert.deepEqual(
    (await read())?.prs.map((pr) => pr.number),
    [3027],
  );

  // Rotating the local owner leaves Alice's session outside every caller's scope: an admin now
  // acts for Mallory, so both an edit and a run claim on it fail closed.
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'mallory';
  await assert.rejects(
    call(alice, Methods.NATIVE_SESSION_LINKS_UPDATE, {
      sessionId: child.id,
      add: { tickets: [{ tracker: 'jira', key: 'SPOOF-2' }] },
    }),
    /another principal scope/,
  );
  await assert.rejects(
    call(alice, Methods.RUN_CREATE, {
      flowType: 'dev',
      project: 'canary',
      ticketOrPr: 'CANARY-2',
      taskFile: path.join(home, 'TASK.md'),
      nativeSession: claim,
    }),
    /does not belong/,
  );
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'alice';
});

test('a worktree session groups and searches by its detected repo, and an unlinked one heals', async () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
  const main = path.join(home, 'git', 'app');
  mkdirSync(main, { recursive: true });
  git(main, 'init', '--quiet', '--initial-branch=main');
  git(main, 'commit', '--quiet', '--allow-empty', '-m', 'init');
  git(main, 'remote', 'add', 'origin', 'github.com-deeeed:deeeed/app.git');
  const worktree = path.join(home, 'git', 'app-worktrees', 'feat-live');
  git(main, 'worktree', 'add', '--quiet', '-b', 'feat/live', worktree);

  const { session } = await create({ cwd: worktree });
  assert.deepEqual(session.cwdGit, { repo: 'deeeed/app', branch: 'feat/live' });
  assert.equal(session.workLinks?.repo, 'deeeed/app');
  assert.equal(session.workLinks?.branch, 'feat/live');

  // A gateway that never linked this live session heals it from the next list.
  setSessionLinksDirForTests(path.join(home, 'links-cold'));
  const { sessions } = await call<{ sessions: NativeSessionInfo[] }>(
    alice,
    Methods.NATIVE_SESSION_LIST,
    {},
  );
  const healed = sessions.find((row) => row.id === session.id);
  assert.equal(healed?.workLinks?.repo, 'deeeed/app');
  const search = (query: string) =>
    call<NativeSessionSearchResult>(alice, Methods.NATIVE_SESSION_SEARCH, { query });
  const hits = (await search('repo:deeeed/app branch:feat/live')).hits.map((hit) => hit.sessionId);
  assert.deepEqual(hits, [session.id]);
});
