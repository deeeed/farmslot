import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { NodeFsPathParams, NodeFsReadChunkParams, Principal } from '@farmslot/protocol';

import { fsReadChunk, fsRealpath, fsStat } from '../../../node/src/commands/fs.js';

import { readExternalNativeWorkspaceFile } from './native-workspace-external.js';

const admin: Principal = {
  id: 'preview-admin',
  subject: { type: 'person', displayName: 'Preview admin' },
  roles: [{ role: 'admin', scope: { kind: 'global' } }],
};

/** Reads through the real execution-node fs handlers with `home` as the node user's home. */
function externalReader(home: string, roots: string[]) {
  return (file: string) =>
    readExternalNativeWorkspaceFile(admin, { path: file }, true, {
      resolveSession: async () => ({
        session: {
          id: 'preview-session',
          executionNodeId: 'test-node',
          cwd: path.join(home, 'workspace'),
          approvalMode: 'bypass',
        },
        owner: admin.id,
      }),
      listSlotRoots: async () => [],
      resolveHomeDir: async () => home,
      readExternalFileSettings: async () => ({ externalFileAllowlistRoots: roots }),
      remoteRequest: async (machine, method, params) => {
        assert.equal(machine, 'test-node');
        if (method === 'fs.realpath') return fsRealpath(params as NodeFsPathParams);
        if (method === 'fs.stat') return fsStat(params as NodeFsPathParams);
        if (method === 'fs.readChunk') return fsReadChunk(params as NodeFsReadChunkParams);
        throw new Error(`Unexpected filesystem method: ${method}`);
      },
    });
}

test('external preview resolves home-relative roots with the actual execution-node handlers', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'external-node-proof-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = await realpath(root);
  const allowed = path.join(home, 'allowed');
  const alias = path.join(home, 'alias');
  const blocked = path.join(home, 'blocked');
  const outside = path.join(home, 'outside.md');
  await mkdir(path.join(allowed, '.ssh'), { recursive: true });
  await writeFile(path.join(allowed, 'board.md'), 'preview body');
  await writeFile(path.join(allowed, '.ssh', 'config'), 'fixture');
  await writeFile(outside, 'outside');
  await symlink(outside, path.join(allowed, 'escape.md'));
  await symlink(allowed, alias);
  await symlink(path.join(allowed, '.ssh'), blocked);

  const read = externalReader(home, ['~/alias', blocked]);

  assert.equal((await read('~/alias/board.md')).content, 'preview body');
  assert.equal((await read(path.join(allowed, 'board.md'))).content, 'preview body');
  await assert.rejects(read('~/allowed/escape.md'), {
    code: 'AUTH_FORBIDDEN',
    message: /Settings.*External file folders/,
  });
  await assert.rejects(read('~/allowed/.ssh/config'), {
    code: 'AUTH_FORBIDDEN',
    message: /sensitive-file protection/,
  });
  await assert.rejects(read('~/blocked/config'), {
    code: 'AUTH_FORBIDDEN',
    message: /sensitive-file protection/,
  });
});

test('a whole-home allowlist reads notes but not farm homes, tool auth or env files', async (t) => {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), 'external-home-proof-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const files: Record<string, string> = {
    'dev/notes.md': 'notes',
    'xreview/board.html': '<p>board</p>',
    '.gemini/antigravity-cli/brain/plan.md': 'plan',
    '.farmslot/gateways.json': '{}',
    '.farmslot-dev/gateways.json': '{}',
    '.config/key-rotation/state.json': '{}',
    '.expo/state.json': '{}',
    '.codex/auth.json': '{}',
    'dev/pool.env': 'TOKEN=1',
  };
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(home, rel)), { recursive: true });
    await writeFile(path.join(home, rel), content);
  }
  await symlink(path.join(home, '.farmslot-dev', 'gateways.json'), path.join(home, 'dev', 'x.md'));
  const read = externalReader(home, ['~']);

  assert.equal((await read('~/dev/notes.md')).content, 'notes');
  assert.equal((await read('~/xreview/board.html')).content, '<p>board</p>');
  assert.equal((await read('~/.gemini/antigravity-cli/brain/plan.md')).content, 'plan');
  for (const blocked of [
    '~/.farmslot/gateways.json',
    '~/.farmslot-dev/gateways.json',
    '~/.config/key-rotation/state.json',
    '~/.expo/state.json',
    '~/.codex/auth.json',
    '~/dev/pool.env',
    '~/dev/x.md',
  ]) {
    await assert.rejects(
      read(blocked),
      { code: 'AUTH_FORBIDDEN', message: /sensitive-file/ },
      blocked,
    );
  }
});
