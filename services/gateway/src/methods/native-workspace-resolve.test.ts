import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { NativeApprovalMode, Principal } from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';

import { readExternalNativeWorkspaceFile } from './native-workspace-external.js';
import { scopeNativeWorkspaceResolveParams } from './native-workspace-resolve.js';

const ADMIN: Principal = {
  id: 'principal-admin',
  subject: { type: 'person', displayName: 'admin' },
  roles: [{ role: 'admin', scope: { kind: 'global' } }],
};
const OPERATOR: Principal = {
  id: 'principal-owner',
  subject: { type: 'person', displayName: 'native-user' },
  roles: [{ role: 'operator', scope: { kind: 'global' } }],
};
const HOME = '/Users/me';
const SLOT = '/Users/me/dev/farmslot-wt/slot-1';

function deps(
  executionNodeId: string,
  approvalMode: NativeApprovalMode,
  seen: string[] = [],
  roots: string[] = [],
) {
  return {
    readExternalFileSettings: async () => ({ externalFileAllowlistRoots: roots }),
    resolveHomeDir: async (node: string) => {
      seen.push(`home:${node}`);
      return HOME;
    },
    listSlotRoots: async (node: string) => {
      seen.push(`slots:${node}`);
      return [{ slotId: 'slot-1', root: SLOT }];
    },
    resolveSession: async () => ({
      session: { id: 'sess-1', cwd: `${HOME}/xreview/lead`, executionNodeId, approvalMode },
      owner: 'owner',
    }),
  };
}

const params = (baseDirs: string[]) => ({
  sessionId: 'sess-1',
  executionNodeId: 'local',
  paths: ['02-org-adoption/CONTEXT.md'],
  baseDirs,
});

async function externalFolder(t: { after: (cleanup: () => Promise<void>) => void }) {
  const folder = await mkdtemp(path.join(tmpdir(), 'native-workspace-resolve-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return realpath(folder);
}

test('an Ask session keeps only base directories inside a registered slot', async () => {
  const scoped = await scopeNativeWorkspaceResolveParams(
    OPERATOR,
    params([`${HOME}/dev/acme/notes-repo`, `${SLOT}/docs`, SLOT]),
    true,
    deps('local', 'ask'),
  );
  assert.deepEqual(scoped.params.baseDirs, [`${SLOT}/docs`, SLOT]);
  assert.deepEqual(scoped.params.paths, ['02-org-adoption/CONTEXT.md']);
});

test('an admin in Bypass keeps only registered or allowlisted base directories', async (t) => {
  const folder = await externalFolder(t);
  const scoped = await scopeNativeWorkspaceResolveParams(
    ADMIN,
    params([folder, `${folder}/.ssh`, `${folder}-other`, SLOT]),
    true,
    deps('local', 'bypass', [], [folder]),
  );
  assert.deepEqual(scoped.params.baseDirs, [folder, SLOT]);
});

test('configured directory aliases and real paths search the same canonical directory', async (t) => {
  const folder = await externalFolder(t);
  const canonical = path.join(folder, 'actual');
  const configured = path.join(canonical, 'alias');
  await mkdir(canonical);
  await symlink(canonical, configured);
  const scoped = await scopeNativeWorkspaceResolveParams(
    ADMIN,
    params([`${configured}/docs`, `${canonical}/docs`, `${canonical}-other`]),
    true,
    deps('local', 'bypass', [], [configured]),
  );
  assert.deepEqual(scoped.params.baseDirs, [`${canonical}/docs`]);
  for (const spelling of [configured, canonical]) {
    const result = { resolved: [`${spelling}/docs/guide.md`] };
    assert.deepEqual(scoped.admit(result), result);
  }
});

test('a Bypass target the preview would refuse is not reported as resolved', async () => {
  const scoped = await scopeNativeWorkspaceResolveParams(
    ADMIN,
    { ...params([`${HOME}/dev/acme/notes-repo`, SLOT]), paths: ['a.md', 'b.md', 'c.md', 'd.md'] },
    true,
    deps('local', 'bypass'),
  );
  const cwdEnv = `${HOME}/xreview/lead/.env`;
  const outsideEnv = `${HOME}/dev/acme/notes-repo/.env`;
  const slotEnv = `${SLOT}/config/.env`;
  assert.deepEqual(scoped.admit({ resolved: [cwdEnv, outsideEnv, slotEnv, null] }), {
    resolved: [cwdEnv, null, slotEnv, null],
  });
});

test('base directories keep the conversation order, nearest named first, in every mode', async (t) => {
  const other = await externalFolder(t);
  const bypass = await scopeNativeWorkspaceResolveParams(
    ADMIN,
    params([other, `${HOME}/.ssh`, `${SLOT}/config`]),
    true,
    deps('local', 'bypass', [], [other]),
  );
  assert.deepEqual(bypass.params.baseDirs, [other, `${SLOT}/config`]);
  const ask = await scopeNativeWorkspaceResolveParams(
    ADMIN,
    params([other, `${SLOT}/config`]),
    true,
    deps('local', 'ask'),
  );
  assert.deepEqual(ask.params.baseDirs, [`${SLOT}/config`]);
});

test('in Bypass the first existing match decides: an eligible one wins, a denied one is refused', async (t) => {
  const other = await externalFolder(t);
  const scoped = await scopeNativeWorkspaceResolveParams(
    ADMIN,
    { ...params([other, SLOT]), paths: ['docs/plan.md', '.env'] },
    true,
    deps('local', 'bypass', [], [other]),
  );
  // As the native host does: the cwd, then each base in order, first existing file wins.
  const existing = new Set([
    `${other}/docs/plan.md`,
    `${SLOT}/docs/plan.md`,
    `${other}/.env`,
    `${SLOT}/.env`,
  ]);
  const host = (paths: string[], baseDirs: string[]) => ({
    resolved: paths.map(
      (path) => baseDirs.map((dir) => `${dir}/${path}`).find((file) => existing.has(file)) ?? null,
    ),
  });
  assert.deepEqual(scoped.params.baseDirs, [other, SLOT]);
  assert.deepEqual(scoped.admit(host(['docs/plan.md', '.env'], [other, SLOT])), {
    resolved: [`${other}/docs/plan.md`, null],
  });
});

test('a result without one string or null per path resolves nothing', async () => {
  const scoped = await scopeNativeWorkspaceResolveParams(
    OPERATOR,
    params([`${SLOT}/docs`]),
    true,
    deps('local', 'ask'),
  );
  const none = { resolved: [null] };
  assert.deepEqual(scoped.admit({ resolved: [`${SLOT}/docs/a.md`, null] }), none);
  assert.deepEqual(scoped.admit({ resolved: [42] }), none);
  assert.deepEqual(scoped.admit(undefined), none);
  assert.deepEqual(scoped.admit({ resolved: [`${SLOT}/docs/a.md`] }), {
    resolved: [`${SLOT}/docs/a.md`],
  });
});

test('base directories are checked against the remote node of the session', async () => {
  const seen: string[] = [];
  const scoped = await scopeNativeWorkspaceResolveParams(
    OPERATOR,
    { ...params([`${SLOT}/docs`]), executionNodeId: 'workstation-a' },
    true,
    deps('workstation-a', 'ask', seen),
  );
  assert.deepEqual(scoped.params.baseDirs, [`${SLOT}/docs`]);
  assert.deepEqual(seen, ['home:workstation-a', 'slots:workstation-a']);
});

test('absolute, home and parent paths are refused before any node is asked', async () => {
  for (const paths of [['/etc/passwd'], ['~/notes.md'], ['../up/file.md'], []]) {
    await assert.rejects(
      scopeNativeWorkspaceResolveParams(
        ADMIN,
        { sessionId: 'sess-1', paths },
        true,
        deps('local', 'bypass'),
      ),
      (error: unknown) => error instanceof GatewayMethodError && error.code === 'INVALID_PARAMS',
    );
  }
  await assert.rejects(
    scopeNativeWorkspaceResolveParams(
      ADMIN,
      params(['relative/dir']),
      true,
      deps('local', 'bypass'),
    ),
    (error: unknown) => error instanceof GatewayMethodError && error.code === 'INVALID_PARAMS',
  );
});

test('an absolute path on a remote node opens through that node', async () => {
  const file = `${SLOT}/docs/plan.md`;
  const calls: string[] = [];
  const bytes = Buffer.from('# plan\n');
  const result = await readExternalNativeWorkspaceFile(
    OPERATOR,
    { sessionId: 'sess-1', executionNodeId: 'workstation-a', path: file },
    true,
    {
      ...deps('workstation-a', 'ask'),
      remoteRequest: async (machine: string, method: string) => {
        calls.push(`${machine}:${method}`);
        return method === 'fs.stat'
          ? { size: bytes.length, isFile: true }
          : { offset: 0, bytesRead: bytes.length, content: bytes.toString('base64'), eof: true };
      },
    },
  );
  assert.equal(result.content, '# plan\n');
  assert.equal(result.path, file);
  assert.deepEqual(calls, ['workstation-a:fs.stat', 'workstation-a:fs.readChunk']);
});
