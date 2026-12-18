import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  WORKSPACE_DIRECTORY_ENTRY_LIMIT,
  WORKSPACE_PDF_LIMIT,
} from '@farmslot/agent-runtime/native/workspace-files';
import { DEFAULT_PI_MODEL, type NodeFsPathParams, type Principal } from '@farmslot/protocol';

import { fsList, fsReadChunk, fsRealpath, fsStat } from '../../../node/src/commands/fs.js';
import { GatewayMethodError } from '../core/method-error.js';
import { readWorkspaceText, WORKSPACE_TEXT_LIMIT, workspacePath } from '../core/workspace-files.js';
import { nodeModelCatalogs } from '../runners/model-catalog.js';
import { getRunnerDefinition } from '../runners/registry.js';
import { createGatewayAuthRuntime } from '../security/auth.js';

import {
  nativeModelPreferences,
  nativeNodeModels,
  nativeWorkspaceChanges,
  nativeWorkspaceDiff,
  nativeWorkspaceList,
} from './native-workspace.js';
import {
  type ExternalWorkspaceDeps,
  readExternalNativeWorkspaceFile,
} from './native-workspace-external.js';
import {
  isAllowedNativeWorkspaceMediaMime,
  serveNativeWorkspaceFileRequest,
} from './native-workspace-file.js';

test('workspace reads reject traversal, symlinks, directories, binary and oversized files', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'native-files-'));
  try {
    await writeFile(path.join(root, 'safe.txt'), 'safe');
    await mkdir(path.join(root, 'nested'));
    await symlink(path.join(root, 'safe.txt'), path.join(root, 'link'));
    await symlink(tmpdir(), path.join(root, 'outside'));
    assert.equal(await readWorkspaceText(root, 'safe.txt'), 'safe');
    for (const relative of [
      '../safe.txt',
      '/tmp/a',
      '.git/config',
      '.GiT/config',
      'nested/../../safe.txt',
      'link',
      'outside/test',
    ])
      await assert.rejects(workspacePath(root, relative));
    await assert.rejects(readWorkspaceText(root, 'nested'), /regular file/);
    await writeFile(path.join(root, 'binary'), Buffer.from([0, 1, 2]));
    await assert.rejects(readWorkspaceText(root, 'binary'), /Binary/);
    await writeFile(path.join(root, 'large'), Buffer.alloc(WORKSPACE_TEXT_LIMIT + 1, 'x'));
    await assert.rejects(readWorkspaceText(root, 'large'), /viewer limit/);
    assert.equal(
      (await nativeWorkspaceList(root, '.')).entries.some(
        (entry) => entry.name === 'outside' || entry.name === 'link',
      ),
      false,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Git changes remain scoped to session subdirectory and use literal filenames', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'native-git-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  try {
    await mkdir(path.join(root, 'nested'));
    await writeFile(path.join(root, 'outside.ts'), 'outside\n');
    await writeFile(path.join(root, 'nested', 'one.ts'), 'before\n');
    await writeFile(path.join(root, 'nested', '*.ts'), 'literal before\n');
    git('init');
    git('add', '.');
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '-m',
      'fixture',
    );
    await writeFile(path.join(root, 'outside.ts'), 'outside changed\n');
    await writeFile(path.join(root, 'nested', 'one.ts'), 'after\n');
    await writeFile(path.join(root, 'nested', '*.ts'), 'literal after\n');
    await writeFile(path.join(root, 'nested', ':new.ts'), 'new file\n');
    const cwd = path.join(root, 'nested');
    const changes = await nativeWorkspaceChanges(cwd);
    assert.deepEqual(changes.files.map((entry) => entry.path).sort(), [
      '*.ts',
      ':new.ts',
      'one.ts',
    ]);
    const literal = await nativeWorkspaceDiff(cwd, '*.ts');
    assert.match(literal, /literal after/);
    assert.doesNotMatch(literal, /one.ts|outside/);
    assert.match(await nativeWorkspaceDiff(cwd, ':new.ts'), /\+new file/);
    await assert.rejects(nativeWorkspaceDiff(cwd, '../outside.ts'));
    assert.equal(await nativeWorkspaceDiff(cwd, ':(glob)*'), '');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('large change lists are capped without hiding a directly requested file diff', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'native-large-changes-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  try {
    git('init');
    await writeFile(path.join(root, 'tracked.txt'), 'before\n');
    git('add', '.');
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '-m',
      'fixture',
    );
    await Promise.all(
      Array.from({ length: 502 }, (_, index) =>
        writeFile(path.join(root, `file-${String(index).padStart(4, '0')}.txt`), 'payload\n'),
      ),
    );
    const changes = await nativeWorkspaceChanges(root);
    assert.equal(changes.files.length, 500);
    assert.equal(changes.truncated, true);
    assert.match(await nativeWorkspaceDiff(root, 'file-0501.txt'), /\+payload/);
    await writeFile(path.join(root, 'tracked.txt'), Buffer.alloc(WORKSPACE_TEXT_LIMIT + 100, 'x'));
    await assert.rejects(
      nativeWorkspaceDiff(root, 'tracked.txt'),
      /Diff exceeds the 1 MiB viewer limit/,
    );
    await writeFile(path.join(root, 'many-lines.txt'), '\n'.repeat(WORKSPACE_TEXT_LIMIT));
    await assert.rejects(
      nativeWorkspaceDiff(root, 'many-lines.txt'),
      /Diff exceeds the 1 MiB viewer limit/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi's native picker offers its provider-qualified default unless an operator saved one", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'native-pi-picker-'));
  const previous = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  const pi = getRunnerDefinition('pi').nativeChoices!;
  const picker = nativeModelPreferences('pi', pi.models, pi.defaultModel);
  assert.equal(picker.defaultModel, DEFAULT_PI_MODEL);
  assert.deepEqual(picker.models, [DEFAULT_PI_MODEL]);
  // An operator's saved default still wins.
  await writeFile(
    path.join(home, 'runner-visible-models.json'),
    JSON.stringify({ version: 1, byRunner: {}, defaults: { pi: 'anthropic/claude-opus-5' } }),
  );
  assert.equal(
    nativeModelPreferences('pi', pi.models, pi.defaultModel).defaultModel,
    'anthropic/claude-opus-5',
  );
  // A runner whose native default is its terminal default keeps it.
  const claude = getRunnerDefinition('claude');
  assert.equal(
    nativeModelPreferences('claude', claude.nativeChoices!.models, claude.defaultModel)
      .defaultModel,
    claude.defaultModel,
  );
});

test('Pi and OpenCode native pickers list the models of the node each context runs on', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'native-node-models-'));
  const previous = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  // Context node ids map to the pool machines that list models; 'local' is the gateway host's pool.
  const contexts = new Map([
    ['local', 'nw-host'],
    ['nw-mini', 'nw-mini'],
  ]);
  const piDefault = getRunnerDefinition('pi').nativeChoices!.defaultModel;
  // Before any node lists, there are no node entries: sessions keep the default-only `models`.
  assert.equal(nativeNodeModels('pi', piDefault, contexts), undefined);
  nodeModelCatalogs.record('pi', 'nw-mini', [
    'litellm/glm-5p3',
    'anthropic/claude-haiku-4-5',
    'amazon-bedrock/anthropic.claude-opus-5-5',
    'xai/grok-4.7',
  ]);
  assert.deepEqual(nativeNodeModels('pi', piDefault, contexts), {
    'nw-mini': ['litellm/glm-5p3', 'xai/grok-4.7'],
  });
  // A default the node does not list cannot run there, so it is not offered.
  assert.deepEqual(nativeNodeModels('pi', 'xai/grok-5', contexts)?.['nw-mini'], [
    'litellm/glm-5p3',
    'xai/grok-4.7',
  ]);
  nodeModelCatalogs.record('opencode', 'nw-host', ['opencode/big-pickle', 'litellm/kimi-k3']);
  assert.deepEqual(nativeNodeModels('opencode', null, contexts), { local: ['litellm/kimi-k3'] });
  // A saved visible set and default narrow each node to what it lists.
  await writeFile(
    path.join(home, 'runner-visible-models.json'),
    JSON.stringify({
      version: 1,
      byRunner: { pi: ['litellm/kimi-k3', 'litellm/glm-5p3'] },
      defaults: { pi: 'litellm/kimi-k3' },
    }),
  );
  assert.deepEqual(nativeNodeModels('pi', piDefault, contexts), { 'nw-mini': ['litellm/glm-5p3'] });
  // A saved set the node lists none of leaves the node's own models, never models it lacks.
  await writeFile(
    path.join(home, 'runner-visible-models.json'),
    JSON.stringify({ version: 1, byRunner: { pi: ['litellm/kimi-k3'] } }),
  );
  assert.deepEqual(nativeNodeModels('pi', piDefault, contexts), {
    'nw-mini': ['litellm/glm-5p3', 'xai/grok-4.7'],
  });
  assert.equal(nativeNodeModels('claude', 'opus', contexts), undefined);
});

test('native picker keeps native ids and saved preferences when worker aliases differ', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'native-router-picker-'));
  const previous = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  const canonical = 'localsparks/GLM-5.3-Flash-s12';
  const alias = 'router/GLM-5.3-Flash-s12';
  const hidden = 'amazon-bedrock/fixture';
  const file = path.join(home, 'runner-visible-models.json');
  const saved = JSON.stringify({
    version: 1,
    byRunner: { pi: [alias, canonical, hidden] },
    defaults: { pi: alias },
  });
  await writeFile(file, saved);
  nodeModelCatalogs.record('pi', 'picker-alias-node', [canonical, hidden], { [alias]: canonical }, [
    alias,
    hidden,
  ]);
  assert.deepEqual(nativeNodeModels('pi', alias, new Map([['fixture', 'picker-alias-node']])), {
    fixture: [alias, hidden],
  });
  const { readFile } = await import('node:fs/promises');
  assert.equal(await readFile(file, 'utf8'), saved);
});

const ADMIN_PRINCIPAL: Principal = {
  id: 'principal-admin',
  subject: { type: 'person', displayName: 'admin' },
  roles: [{ role: 'admin', scope: { kind: 'global' } }],
};

const NON_ADMIN_PRINCIPAL: Principal = {
  id: 'principal-owner',
  subject: { type: 'person', displayName: 'native-user' },
  roles: [{ role: 'operator', scope: { kind: 'global' } }],
};

test('external workspace read allows registered slot files in non-bypass mode and rejects symlinks/.git', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'native-ext-slot-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const sessionCwd = path.join(root, 'slot-a');
  const slotB = path.join(root, 'slot-b');
  const outsideFile = path.join(root, 'outside.txt');
  await mkdir(path.join(sessionCwd), { recursive: true });
  await mkdir(path.join(slotB, 'temp', 'runs'), { recursive: true });
  await mkdir(path.join(slotB, '.git'), { recursive: true });
  const tracePath = path.join(slotB, 'temp', 'runs', 'trace.json');
  await writeFile(tracePath, '{"step":1}');
  await writeFile(path.join(slotB, '.git', 'config'), '[core]');
  await writeFile(outsideFile, 'outside-secret');
  await symlink(outsideFile, path.join(slotB, 'escape.txt'));

  const baseDeps = {
    resolveHomeDir: async () => root,
    listSlotRoots: async () => [{ slotId: 'slot-b', root: slotB }],
    resolveSession: async () => ({
      session: {
        id: 'sess-1',
        cwd: sessionCwd,
        executionNodeId: 'local',
        approvalMode: 'ask' as const,
      },
      owner: NON_ADMIN_PRINCIPAL.id,
    }),
  };

  // Layer 1: registered slot match works in non-bypass mode even for non-admin native-owner.
  const result = await readExternalNativeWorkspaceFile(
    NON_ADMIN_PRINCIPAL,
    { sessionId: 'sess-1', executionNodeId: 'local', path: '~/slot-b/temp/runs/trace.json' },
    true,
    baseDeps,
  );
  assert.equal(result.content, '{"step":1}');
  assert.equal(result.externalSource?.kind, 'slot');
  assert.equal(result.externalSource?.label, 'slot-b');

  // Layer 1 rejects symlinks inside a registered slot even for admin + bypass.
  await assert.rejects(
    readExternalNativeWorkspaceFile(
      ADMIN_PRINCIPAL,
      { sessionId: 'sess-1', executionNodeId: 'local', path: path.join(slotB, 'escape.txt') },
      true,
      {
        ...baseDeps,
        resolveSession: async () => ({
          session: {
            id: 'sess-1',
            cwd: sessionCwd,
            executionNodeId: 'local',
            approvalMode: 'bypass' as const,
          },
          owner: ADMIN_PRINCIPAL.id,
        }),
      },
    ),
    (error: unknown) => error instanceof GatewayMethodError && error.code === 'AUTH_FORBIDDEN',
  );

  // Layer 1 rejects .git inside a registered slot.
  await assert.rejects(
    readExternalNativeWorkspaceFile(
      ADMIN_PRINCIPAL,
      { sessionId: 'sess-1', executionNodeId: 'local', path: path.join(slotB, '.git', 'config') },
      true,
      baseDeps,
    ),
    (error: unknown) => error instanceof GatewayMethodError && error.code === 'AUTH_FORBIDDEN',
  );
});

test('home-relative links inside an Ask workspace use the confined workspace reader', async (t) => {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), 'native-home-workspace-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cwd = path.join(home, 'project');
  await mkdir(cwd);
  await writeFile(path.join(cwd, 'README.md'), 'workspace read');
  await writeFile(path.join(home, 'outside.md'), 'outside workspace');
  await symlink(path.join(home, 'outside.md'), path.join(cwd, 'link.md'));
  const alias = path.join(home, 'workspace-alias');
  await symlink(cwd, alias);
  const deps = {
    resolveHomeDir: async () => home,
    listSlotRoots: async () => [],
    readExternalFileSettings: async () => ({ externalFileAllowlistRoots: [] }),
    resolveSession: async () => ({
      session: { id: 'standalone', cwd, executionNodeId: 'local', approvalMode: 'ask' as const },
      owner: NON_ADMIN_PRINCIPAL.id,
    }),
  };
  const read = (file: string) =>
    readExternalNativeWorkspaceFile(NON_ADMIN_PRINCIPAL, { path: file }, false, deps);
  assert.deepEqual(await read('~/project/README.md'), {
    path: 'README.md',
    content: 'workspace read',
  });
  assert.deepEqual(
    await readExternalNativeWorkspaceFile(
      NON_ADMIN_PRINCIPAL,
      { path: '~/project/README.md' },
      false,
      {
        ...deps,
        resolveSession: async () => {
          const resolved = await deps.resolveSession();
          return { ...resolved, session: { ...resolved.session, cwd: alias } };
        },
      },
    ),
    { path: 'README.md', content: 'workspace read' },
  );
  await assert.rejects(read('~/project/link.md'), {
    code: 'AUTH_FORBIDDEN',
    message: /symlinks are not readable/,
  });
  await assert.rejects(read('~/outside.md'), {
    code: 'AUTH_FORBIDDEN',
    message: /admin authority/,
  });
});

test('external workspace reads require admin, Bypass and an allowed folder outside slots', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'native-ext-layer2-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const sessionCwd = path.join(root, 'workspace');
  const otherDir = path.join(root, 'logs');
  const sshDir = path.join(otherDir, '.ssh');
  await mkdir(sessionCwd, { recursive: true });
  await mkdir(otherDir, { recursive: true });
  await mkdir(sshDir, { recursive: true });

  const safeTrace = path.join(otherDir, 'trace.json');
  const envExample = path.join(otherDir, '.env.example');
  const envLocal = path.join(otherDir, '.env.local');
  const sshKey = path.join(sshDir, 'id_rsa');
  const symlinkToKey = path.join(otherDir, 'harmless.log');
  const outside = path.join(root, 'outside.md');
  const escape = path.join(otherDir, 'escape.md');
  await writeFile(safeTrace, '{"ok":true}');
  await writeFile(envExample, 'FOO=bar\n');
  await writeFile(envLocal, 'API_KEY=secret\n');
  await writeFile(sshKey, 'PRIVATE KEY');
  await symlink(sshKey, symlinkToKey);
  await writeFile(outside, 'outside\n');
  await symlink(outside, escape);

  const makeDeps = (approvalMode: 'ask' | 'bypass', folders = ['~/logs']) => ({
    resolveHomeDir: async () => root,
    listSlotRoots: async () => [],
    readExternalFileSettings: async () => ({ externalFileAllowlistRoots: folders }),
    resolveSession: async () => ({
      session: {
        id: 'sess-2',
        cwd: sessionCwd,
        executionNodeId: 'local',
        approvalMode,
      },
      owner: ADMIN_PRINCIPAL.id,
    }),
  });

  // Allowed for admin + bypass on non-sensitive files (including .env.example).
  const ok = await readExternalNativeWorkspaceFile(
    ADMIN_PRINCIPAL,
    { sessionId: 'sess-2', executionNodeId: 'local', path: '~/logs/trace.json' },
    true,
    makeDeps('bypass'),
  );
  assert.equal(ok.content, '{"ok":true}');
  assert.deepEqual(ok.externalSource, { kind: 'external', label: 'External file' });

  const exampleOk = await readExternalNativeWorkspaceFile(
    ADMIN_PRINCIPAL,
    { sessionId: 'sess-2', executionNodeId: 'local', path: envExample },
    true,
    makeDeps('bypass'),
  );
  assert.equal(exampleOk.content, 'FOO=bar\n');

  for (const [target, folders] of [
    ['~/logs/trace.json', []],
    [outside, ['~/logs']],
    [`${otherDir}/../outside.md`, ['~/logs']],
    [escape, ['~/logs']],
  ] as const) {
    await assert.rejects(
      readExternalNativeWorkspaceFile(
        ADMIN_PRINCIPAL,
        { sessionId: 'sess-2', path: target },
        true,
        makeDeps('bypass', [...folders]),
      ),
      { code: 'AUTH_FORBIDDEN', message: /Settings.*External file folders/ },
    );
  }

  // Refused for admin when session is NOT in bypass mode.
  await assert.rejects(
    readExternalNativeWorkspaceFile(
      ADMIN_PRINCIPAL,
      { sessionId: 'sess-2', executionNodeId: 'local', path: '~/logs/trace.json' },
      true,
      makeDeps('ask'),
    ),
    /Bypass \/ yolo mode/,
  );

  // Refused for non-admin principal even when session IS in bypass mode.
  await assert.rejects(
    readExternalNativeWorkspaceFile(
      NON_ADMIN_PRINCIPAL,
      { sessionId: 'sess-2', executionNodeId: 'local', path: safeTrace },
      true,
      makeDeps('bypass'),
    ),
    /admin authority/,
  );

  // Refused on sensitive-path denylist (.env.local, ~/.ssh/id_rsa, and symlink to ~/.ssh/id_rsa).
  for (const blocked of [envLocal, sshKey, symlinkToKey, '~/logs/.ssh/id_rsa']) {
    await assert.rejects(
      readExternalNativeWorkspaceFile(
        ADMIN_PRINCIPAL,
        { sessionId: 'sess-2', executionNodeId: 'local', path: blocked },
        true,
        makeDeps('bypass'),
      ),
      /sensitive-file protection/,
    );
  }
});

test('external workspace read on remote node checks realpath denylist before reading chunks', async () => {
  let readChunkCalled = false;
  const result = await readExternalNativeWorkspaceFile(
    ADMIN_PRINCIPAL,
    { sessionId: 'sess-remote', executionNodeId: 'worker-mac', path: '~/runs/trace.json' },
    true,
    {
      resolveHomeDir: async () => '/remote/home',
      listSlotRoots: async () => [],
      readExternalFileSettings: async () => ({ externalFileAllowlistRoots: ['~/runs'] }),
      resolveSession: async () => ({
        session: {
          id: 'sess-remote',
          cwd: '/Users/dev/project',
          executionNodeId: 'worker-mac',
          approvalMode: 'bypass',
        },
        owner: ADMIN_PRINCIPAL.id,
      }),
      remoteRequest: async (_machine, method, rawParams) => {
        if (method === 'fs.realpath') {
          const { relPath } = rawParams as { relPath: string };
          return { path: `/volumes/${relPath}` };
        }
        if (method === 'fs.stat') {
          const p = rawParams as { root: string; relPath: string; noSymlinks?: boolean };
          assert.equal(p.root, '/');
          assert.equal(p.relPath, 'volumes/remote/home/runs/trace.json');
          assert.equal(p.noSymlinks, true);
          return { size: 11, isFile: true };
        }
        if (method === 'fs.readChunk') {
          readChunkCalled = true;
          return {
            offset: 0,
            bytesRead: 11,
            eof: true,
            content: Buffer.from('{"ok":true}').toString('base64'),
          };
        }
        throw new Error(`Unexpected remote method ${method}`);
      },
    },
  );
  assert.equal(readChunkCalled, true);
  assert.equal(result.content, '{"ok":true}');
  assert.equal(result.path, '/volumes/remote/home/runs/trace.json');
  assert.equal(result.externalSource?.kind, 'external');

  // Symlink resolving to sensitive target on remote node is blocked before fs.stat/fs.readChunk.
  let remoteReadAttempted = false;
  await assert.rejects(
    readExternalNativeWorkspaceFile(
      ADMIN_PRINCIPAL,
      { sessionId: 'sess-remote', executionNodeId: 'worker-mac', path: '~/runs/innocent.txt' },
      true,
      {
        resolveHomeDir: async () => '/remote/home',
        listSlotRoots: async () => [],
        readExternalFileSettings: async () => ({ externalFileAllowlistRoots: ['~/runs'] }),
        resolveSession: async () => ({
          session: {
            id: 'sess-remote',
            cwd: '/Users/dev/project',
            executionNodeId: 'worker-mac',
            approvalMode: 'bypass',
          },
          owner: ADMIN_PRINCIPAL.id,
        }),
        remoteRequest: async (_machine, method, rawParams) => {
          if (method === 'fs.realpath') {
            return {
              path:
                (rawParams as { relPath: string }).relPath === 'remote/home/runs'
                  ? '/remote/home/runs'
                  : '/remote/home/.ssh/id_rsa',
            };
          }
          remoteReadAttempted = true;
          throw new Error('should not read');
        },
      },
    ),
    /sensitive-file protection/,
  );
  assert.equal(remoteReadAttempted, false);
});

test('external directory links list allowlisted folders and PDFs stream as media', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'native-ext-dir-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionCwd = path.join(root, 'workspace');
  const perps = path.join(root, 'dev', '11-us-perps');
  await mkdir(path.join(perps, 'notes'), { recursive: true });
  await mkdir(sessionCwd, { recursive: true });
  await mkdir(path.join(root, 'private'));
  await writeFile(path.join(perps, 'adr-0071-explainer.pdf'), '%PDF-1.4\n');
  await symlink(path.join(root, 'private'), path.join(perps, 'linked'));
  await symlink(path.join(root, 'private'), path.join(root, 'dev', 'escape'));
  const deps: ExternalWorkspaceDeps = {
    resolveHomeDir: async () => root,
    listSlotRoots: async () => [],
    readExternalFileSettings: async () => ({ externalFileAllowlistRoots: ['~/dev'] }),
    resolveSession: async () => ({
      session: { id: 's', cwd: sessionCwd, executionNodeId: 'local', approvalMode: 'bypass' },
      owner: ADMIN_PRINCIPAL.id,
    }),
  };
  const read = (target: string) =>
    readExternalNativeWorkspaceFile(ADMIN_PRINCIPAL, { sessionId: 's', path: target }, true, deps);

  const listing = await read('~/dev/11-us-perps');
  assert.deepEqual(listing.directory?.entries, [
    { path: `${perps}/notes`, name: 'notes', directory: true },
    { path: `${perps}/adr-0071-explainer.pdf`, name: 'adr-0071-explainer.pdf', directory: false },
  ]);
  const pdf = await read(`${perps}/adr-0071-explainer.pdf`);
  assert.equal(pdf.mediaKind, 'pdf');
  assert.equal(pdf.content, '');
  for (const denied of [path.join(root, 'private'), '~/dev/escape', `${perps}/linked`])
    await assert.rejects(read(denied), { code: 'AUTH_FORBIDDEN' });
  assert.equal(isAllowedNativeWorkspaceMediaMime('application/pdf'), true);
  assert.equal(isAllowedNativeWorkspaceMediaMime('application/zip'), false);
});

test('remote folder listings come from the node already filtered and capped', async (t) => {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), 'native-ext-remote-dir-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const perps = path.join(home, 'dev', '11-us-perps');
  const big = path.join(home, 'dev', 'big');
  await mkdir(path.join(perps, 'notes'), { recursive: true });
  await mkdir(big, { recursive: true });
  await mkdir(path.join(home, 'private'));
  await writeFile(path.join(perps, 'deck.pdf'), '%PDF-1.4\n');
  await symlink(path.join(home, 'private'), path.join(perps, 'outside'));
  await symlink(path.join(perps, 'deck.pdf'), path.join(perps, 'alias.pdf'));
  await Promise.all(
    Array.from({ length: WORKSPACE_DIRECTORY_ENTRY_LIMIT + 1 }, (_, index) =>
      writeFile(path.join(big, `f${index}.txt`), ''),
    ),
  );
  const listed: number[] = [];
  const deps: ExternalWorkspaceDeps = {
    resolveHomeDir: async () => home,
    listSlotRoots: async () => [],
    readExternalFileSettings: async () => ({
      externalFileAllowlistRoots: ['~/dev/11-us-perps', '~/dev/big'],
    }),
    resolveSession: async () => ({
      session: {
        id: 'r',
        cwd: path.join(home, 'w'),
        executionNodeId: 'worker-mac',
        approvalMode: 'bypass',
      },
      owner: ADMIN_PRINCIPAL.id,
    }),
    remoteRequest: async (_machine, method, params) => {
      if (method === 'fs.realpath') return fsRealpath(params as NodeFsPathParams);
      if (method === 'fs.stat') return fsStat(params as NodeFsPathParams);
      if (method === 'fs.list') {
        const result = await fsList(params as Parameters<typeof fsList>[0]);
        listed.push(result.entries.length);
        return result;
      }
      throw new Error(`Unexpected remote method ${method}`);
    },
  };
  const read = (target: string) =>
    readExternalNativeWorkspaceFile(ADMIN_PRINCIPAL, { sessionId: 'r', path: target }, true, deps);

  // ~/dev/11-us-perps is itself the allowlisted root: an exact root link lists that folder.
  const listing = await read('~/dev/11-us-perps');
  assert.deepEqual(
    listing.directory?.entries.map((entry) => entry.name),
    ['notes', 'deck.pdf'],
    'symlinked folders and files never reach the gateway',
  );
  const capped = await read('~/dev/big');
  assert.equal(capped.directory?.entries.length, WORKSPACE_DIRECTORY_ENTRY_LIMIT);
  assert.equal(capped.directory?.truncated, true);
  assert.deepEqual(listed, [2, WORKSPACE_DIRECTORY_ENTRY_LIMIT], 'the node stops at the cap');
  await assert.rejects(read('~/dev'), { code: 'AUTH_FORBIDDEN' });
  await assert.rejects(read('~/private'), { code: 'AUTH_FORBIDDEN' });
});

test('exact allowlisted and registered slot roots open as folder listings', async (t) => {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), 'native-ext-roots-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const slot = path.join(home, 'slots', 'slot-a');
  await mkdir(path.join(home, 'dev', 'repo'), { recursive: true });
  await mkdir(path.join(slot, 'src'), { recursive: true });
  await mkdir(path.join(home, 'devious'));
  const deps: ExternalWorkspaceDeps = {
    resolveHomeDir: async () => home,
    listSlotRoots: async () => [{ slotId: 'slot-a', root: slot }],
    readExternalFileSettings: async () => ({ externalFileAllowlistRoots: ['~/dev'] }),
    resolveSession: async () => ({
      session: {
        id: 's',
        cwd: path.join(home, 'w'),
        executionNodeId: 'local',
        approvalMode: 'bypass',
      },
      owner: ADMIN_PRINCIPAL.id,
    }),
  };
  const read = (target: string) =>
    readExternalNativeWorkspaceFile(ADMIN_PRINCIPAL, { sessionId: 's', path: target }, true, deps);
  assert.deepEqual(
    (await read('~/dev')).directory?.entries.map((entry) => entry.name),
    ['repo'],
  );
  const slotRoot = await read(slot);
  assert.deepEqual(
    slotRoot.directory?.entries.map((entry) => entry.name),
    ['src'],
  );
  assert.equal(slotRoot.externalSource?.kind, 'slot');
  for (const sibling of ['~/devious', path.join(home, 'slots')])
    await assert.rejects(read(sibling), { code: 'AUTH_FORBIDDEN' });
});

test('the media route refuses PDFs over the preview cap with 413 on local and remote nodes', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'native-ws-pdf-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'repo');
  await mkdir(cwd, { recursive: true });
  await writeFile(path.join(cwd, 'ok.pdf'), '%PDF-1.4\n');
  await writeFile(path.join(cwd, 'huge.pdf'), '');
  await truncate(path.join(cwd, 'huge.pdf'), WORKSPACE_PDF_LIMIT + 1);
  const runtime = createGatewayAuthRuntime({
    FARMSLOT_HOME: path.join(root, 'home'),
    GATEWAY_HOST: '127.0.0.1',
  });
  let node = 'local';
  const server = http.createServer((req, res) => {
    void serveNativeWorkspaceFileRequest(req, res, runtime, {
      resolveSession: async () => ({ id: 's', cwd, executionNodeId: node }),
      remoteRequest: async (_machine, method, params) => {
        if (method === 'fs.stat') return fsStat(params as NodeFsPathParams);
        if (method === 'fs.readChunk')
          return fsReadChunk(params as Parameters<typeof fsReadChunk>[0]);
        throw new Error(`Unexpected remote method ${method}`);
      },
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert(address && typeof address === 'object');
  for (node of ['local', 'worker-mac']) {
    const url = (file: string) =>
      `http://127.0.0.1:${address.port}/api/native-workspace-file?sessionId=s&executionNodeId=${node}&path=${file}`;
    const ok = await fetch(url('ok.pdf'));
    assert.equal(ok.status, 200, node);
    assert.equal(ok.headers.get('content-type'), 'application/pdf');
    assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await ok.text(), '%PDF-1.4\n');
    const huge = await fetch(url('huge.pdf'));
    assert.equal(huge.status, 413, node);
    assert.equal(huge.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await huge.text(), 'PDF exceeds 32 MB preview limit');
  }
});

test('gateway nativeWorkspaceChanges and nativeWorkspaceDiff support branch scope with merge-base and reject unsafe baseRef', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'gateway-branch-diff-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  t.after(() => rm(root, { recursive: true, force: true }));

  git('init', '-q', '-b', 'main');
  await writeFile(path.join(root, 'stats.csv'), 'day,count\n1,10\n');
  git('add', '.');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'commit',
    '-q',
    '-m',
    'base',
  );
  git('checkout', '-q', '-b', 'feat/csv-update');
  await writeFile(path.join(root, 'stats.csv'), 'day,count\n1,10\n2,25\n');
  git('add', '.');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'commit',
    '-q',
    '-m',
    'update csv',
  );

  const working = await nativeWorkspaceChanges(root);
  assert.deepEqual(working.files, []);
  assert.ok(working.availableBaseRefs?.includes('main'));

  const branch = await nativeWorkspaceChanges(root, '.', { scope: 'branch', baseRef: 'main' });
  assert.equal(branch.scope, 'branch');
  assert.equal(branch.baseRef, 'main');
  assert.deepEqual(branch.files, [{ path: 'stats.csv', status: 'M', additions: 1, deletions: 0 }]);

  const branchDiff = await nativeWorkspaceDiff(root, 'stats.csv', {
    scope: 'branch',
    baseRef: 'main',
  });
  assert.match(branchDiff, /\+2,25/);

  for (const unsafe of ['-upload-pack', '../main', 'main..HEAD', 'main ref']) {
    await assert.rejects(
      nativeWorkspaceChanges(root, '.', { scope: 'branch', baseRef: unsafe }),
      /baseRef/,
    );
  }
});
