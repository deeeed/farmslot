import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { Methods, type NativeSessionInfo, type NativeSessionReadResult } from '@farmslot/protocol';

import { NativeSessionClient } from './client.js';
import { NativeSessionMethodError, routeNativeSession } from './service.js';
import { nativeWorkspaceResolve } from './workspace-resolve.js';

/** A host whose only session works in `cwd`. */
class SessionClient extends NativeSessionClient {
  constructor(private readonly session: NativeSessionInfo) {
    super(session.cwd, 'local');
  }
  override read() {
    return Promise.resolve<NativeSessionReadResult>({
      session: this.session,
      events: [],
      cursor: 0,
      hasMore: false,
      commands: [],
      pendingRequests: [],
    });
  }
}

function session(cwd: string): NativeSessionInfo {
  return {
    id: 'session',
    generation: 'g',
    hostPid: 0,
    runner: 'codex',
    nativeSessionId: 'thread',
    ownerPrincipalId: 'owner',
    executionNodeId: 'local',
    accountContextId: 'owner',
    cwd,
    executable: 'codex',
    version: 'fixture',
    mode: 'default',
    accountMode: 'native',
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: false,
      interrupt: true,
      resume: true,
    },
    state: 'idle',
  };
}

async function fixture() {
  // A base directory must be its own real path, so resolve the temp directory's symlinks first.
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'native-resolve-')));
  const cwd = path.join(root, 'ws');
  const other = path.join(root, 'other');
  const outside = path.join(root, 'outside');
  await mkdir(path.join(cwd, 'notes'), { recursive: true });
  await mkdir(path.join(other, '02-org-adoption'), { recursive: true });
  await mkdir(path.join(other, 'notes'), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(cwd, 'notes', 'in-cwd.md'), '# cwd\n');
  await writeFile(path.join(other, 'notes', 'in-cwd.md'), '# other\n');
  await writeFile(path.join(other, '02-org-adoption', 'CONTEXT.md'), '# context\n');
  await writeFile(path.join(outside, 'secret.md'), '# outside\n');
  await symlink(outside, path.join(cwd, 'linked'));
  return { root, cwd, other };
}

test('relative paths resolve under the cwd first, then under earlier directories', async (t) => {
  const { root, cwd, other } = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { resolved } = await nativeWorkspaceResolve(
    cwd,
    ['notes/in-cwd.md', '02-org-adoption/CONTEXT.md', 'missing/nowhere.md'],
    [path.join(root, 'absent'), other],
  );
  assert.deepEqual(resolved, [
    path.join(cwd, 'notes', 'in-cwd.md'),
    path.join(other, '02-org-adoption', 'CONTEXT.md'),
    null,
  ]);
});

test('a path reached through a symlink or naming .git does not resolve', async (t) => {
  const { root, cwd } = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { resolved } = await nativeWorkspaceResolve(cwd, ['linked/secret.md', '.git/config']);
  assert.deepEqual(resolved, [null, null]);
});

test('a base directory reached through a symlink is not searched', async (t) => {
  const { root, cwd } = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { resolved } = await nativeWorkspaceResolve(cwd, ['secret.md'], [path.join(cwd, 'linked')]);
  assert.deepEqual(resolved, [null]);
  const direct = await nativeWorkspaceResolve(cwd, ['secret.md'], [path.join(root, 'outside')]);
  assert.deepEqual(direct.resolved, [path.join(root, 'outside', 'secret.md')]);
});

test('the session host resolves paths and reports a missing file as NOT_FOUND', async (t) => {
  const { root, cwd, other } = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const client = new SessionClient(session(cwd));
  const route = (method: string, params: Record<string, unknown>) =>
    routeNativeSession(client, 'owner', method, { sessionId: 'session', ...params });
  assert.deepEqual(
    await route(Methods.NATIVE_SESSION_WORKSPACE_RESOLVE, {
      paths: ['02-org-adoption/CONTEXT.md'],
      baseDirs: [other],
    }),
    { resolved: [path.join(other, '02-org-adoption', 'CONTEXT.md')] },
  );
  await assert.rejects(
    route(Methods.NATIVE_SESSION_WORKSPACE_RESOLVE, { paths: ['../outside/secret.md'] }),
    (error: unknown) =>
      error instanceof NativeSessionMethodError && error.code === 'INVALID_PARAMS',
  );
  for (const method of [
    Methods.NATIVE_SESSION_WORKSPACE_READ,
    Methods.NATIVE_SESSION_WORKSPACE_LIST,
  ])
    await assert.rejects(
      route(method, { path: '02-org-adoption/CONTEXT.md' }),
      (error: unknown) =>
        error instanceof NativeSessionMethodError &&
        error.code === 'NOT_FOUND' &&
        !error.message.includes('lstat'),
    );
});

test('a missing git binary is not reported as a missing workspace file', async (t) => {
  const { root, cwd } = await fixture();
  const savedPath = process.env.PATH;
  // No directory on PATH holds git, so spawning it fails with ENOENT.
  process.env.PATH = path.join(root, 'no-bin');
  t.after(async () => {
    process.env.PATH = savedPath;
    await rm(root, { recursive: true, force: true });
  });
  const client = new SessionClient(session(cwd));
  await assert.rejects(
    routeNativeSession(client, 'owner', Methods.NATIVE_SESSION_WORKSPACE_CHANGES, {
      sessionId: 'session',
    }),
    (error: unknown) =>
      error instanceof NativeSessionMethodError &&
      error.code !== 'NOT_FOUND' &&
      /spawn git ENOENT/.test(error.message),
  );
});

test('a directory in the cwd does not shadow a file of the same path in a base directory', async (t) => {
  const { root, cwd, other } = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(cwd, '02-org-adoption', 'CONTEXT.md'), { recursive: true });
  const { resolved } = await nativeWorkspaceResolve(cwd, ['02-org-adoption/CONTEXT.md'], [other]);
  assert.deepEqual(resolved, [path.join(other, '02-org-adoption', 'CONTEXT.md')]);
});
