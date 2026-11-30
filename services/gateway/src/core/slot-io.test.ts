import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { WebSocket } from 'ws';

import { NODE_LINK_LIMITS } from '@farmslot/protocol';

import { getNode, registerNode, unregisterByWs } from '../fleet/machine-registry.js';
import {
  failRequestsBoundTo,
  handleNodeResponse,
  NodeRpcTimeoutError,
  NodeTransportUnavailableError,
} from '../fleet/node-rpc.js';

import {
  WORKER_ARTIFACT_COPY_EXCLUDES,
  WORKER_ARTIFACT_COPY_RELATIVE_EXCLUDES,
} from './artifact-copy-policy.js';
import { setFileTransferBroadcast } from './file-transfer.js';
import {
  slotCopyDir,
  SlotCopyDirEntryError,
  type SlotCopyDirSkippedLink,
  slotCopyFile,
  slotFileExists,
  slotReadFileBuffer,
  slotReadFileIfExists,
  slotRenameFile,
  slotWriteFile,
  slotWriteFileBuffer,
  slotWriteFiles,
} from './slot-io.js';

test('slot replacement uses the existing node rename operation on the same filesystem', async () => {
  const calls: Array<{ method: string; params: unknown }> = [];
  const io = {
    host: 'remote.invalid',
    machine: 'replacement-fixture',
    sshTarget: '',
    nodeRequest: async (method: string, params: unknown) => {
      calls.push({ method, params });
      return { ok: true };
    },
  };
  await slotRenameFile(io, '~/worker/task/TASK.md.tmp', '~/worker/task/TASK.md');
  assert.deepEqual(calls, [
    {
      method: 'fs.rename',
      params: { root: '~/worker/task', oldRelPath: 'TASK.md.tmp', newRelPath: 'TASK.md' },
    },
  ]);
  io.nodeRequest = async () => {
    throw new Error('Owner revoked');
  };
  await assert.rejects(
    slotRenameFile(io, '~/worker/task/TASK.md.tmp', '~/worker/task/TASK.md'),
    /Owner revoked/,
  );
});

test('owned remote file operations use their supplied transport and never fall back after denial', async () => {
  const calls: string[] = [];
  const io = {
    host: 'missing.invalid',
    machine: 'unregistered-owner-fixture',
    sshTarget: '',
    nodeRequest: async (method: string) => {
      calls.push(method);
      throw new Error('Owner revoked');
    },
  };
  await assert.rejects(slotFileExists(io, '/owned/task'), /Owner revoked/);
  await assert.rejects(
    slotWriteFiles(io, '/owned/task', [{ path: 'TASK.md', content: '' }]),
    /Owner revoked/,
  );
  await assert.rejects(
    slotWriteFileBuffer(io, '/owned/task/input', Buffer.from('x')),
    /Owner revoked/,
  );
  assert.deepEqual(calls, ['fs.exists', 'fs.writeFiles', 'fs.writeChunk']);
});

test('incremental remote copy skips verified bytes and repairs same-size or resized changes', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'incremental-slot-file-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const destination = path.join(dir, 'report.md');
  let content = Buffer.from('first');
  const calls: string[] = [];
  const ctx = {
    host: 'remote.invalid',
    machine: 'incremental-remote',
    sshTarget: '',
    nodeRequest: async (method: string) => {
      calls.push(method);
      if (method === 'fs.stat') return { size: content.length, isFile: true };
      if (method === 'fs.hash')
        return { size: content.length, sha256: createHash('sha256').update(content).digest('hex') };
      if (method === 'fs.readBase64') return { content: content.toString('base64') };
      throw new Error(`Unexpected RPC ${method}`);
    },
  };
  await writeFile(destination, content);
  assert.equal(
    await slotCopyFile(ctx, '/task/report.md', destination, { skipUnchanged: true }),
    false,
  );
  assert.deepEqual(calls, ['fs.stat', 'fs.hash']);
  content = Buffer.from('other');
  assert.equal(
    await slotCopyFile(ctx, '/task/report.md', destination, { skipUnchanged: true }),
    true,
  );
  assert.deepEqual(await readFile(destination), content);
  content = Buffer.from('longer report');
  assert.equal(
    await slotCopyFile(ctx, '/task/report.md', destination, { skipUnchanged: true }),
    true,
  );
  assert.deepEqual(await readFile(destination), content);
  await writeFile(destination, Buffer.alloc(content.length, 'x'));
  assert.equal(
    await slotCopyFile(ctx, '/task/report.md', destination, { skipUnchanged: true }),
    true,
  );
  assert.deepEqual(await readFile(destination), content);
});

test('incremental directory copy returns zero for matches and retains normal copy defaults', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'incremental-slot-dir-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'source');
  const destination = path.join(dir, 'destination');
  await mkdir(source);
  await writeFile(path.join(source, 'report.md'), 'first');
  const ctx = { host: 'localhost', machine: 'incremental-local', sshTarget: 'localhost' };
  assert.equal(await slotCopyDir(ctx, source, destination, { skipUnchanged: true }), 1);
  assert.equal(await slotCopyDir(ctx, source, destination, { skipUnchanged: true }), 0);
  await writeFile(path.join(source, 'report.md'), 'other');
  assert.equal(await slotCopyDir(ctx, source, destination, { skipUnchanged: true }), 1);
  assert.equal(await slotCopyDir(ctx, source, destination), 1);
});

test('incremental copy preserves the destination when its source hash cannot be verified', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'incremental-slot-denied-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const destination = path.join(dir, 'report.md');
  await writeFile(destination, 'first');
  const calls: string[] = [];
  const ctx = {
    host: 'remote.invalid',
    machine: 'incremental-denied',
    sshTarget: '',
    nodeRequest: async (method: string) => {
      calls.push(method);
      if (method === 'fs.stat') return { size: 5, isFile: true };
      throw new Error('Source disappeared during refresh');
    },
  };
  await assert.rejects(
    slotCopyFile(ctx, '/task/report.md', destination, { skipUnchanged: true }),
    /Source disappeared during refresh/,
  );
  assert.deepEqual(calls, ['fs.stat', 'fs.hash']);
  assert.equal(await readFile(destination, 'utf8'), 'first');
});

test('incremental remote directory progress reports no transferred bytes for matches', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'incremental-slot-progress-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const content = Buffer.from('verified report');
  await writeFile(path.join(dir, 'report.md'), content);
  const calls: string[] = [];
  const ctx = {
    host: 'remote.invalid',
    machine: 'incremental-progress',
    sshTarget: '',
    nodeRequest: async (method: string, input: unknown) => {
      const params = input as { root: string; relPath: string };
      calls.push(method);
      if (method === 'fs.exists') return { exists: true };
      if (method === 'fs.realpath') return { path: path.resolve(params.root, params.relPath) };
      if (method === 'fs.list')
        return { entries: [{ name: 'report.md', type: 'file', size: content.length }] };
      if (method === 'fs.stat') return { size: content.length, isFile: true };
      if (method === 'fs.hash')
        return { size: content.length, sha256: createHash('sha256').update(content).digest('hex') };
      throw new Error(`Unexpected RPC ${method}`);
    },
  };
  const events: Array<{ state: string; bytesTransferred: number; filesCompleted?: number }> = [];
  setFileTransferBroadcast((_event, payload) => events.push(payload as (typeof events)[number]));
  t.after(() => setFileTransferBroadcast(() => {}));
  assert.equal(await slotCopyDir(ctx, '/task/artifacts', dir, { skipUnchanged: true }), 0);
  assert.equal(calls.includes('fs.readBase64'), false);
  assert.equal(calls.includes('fs.readChunk'), false);
  assert.equal(events.at(-1)?.state, 'done');
  assert.equal(events.at(-1)?.filesCompleted, 1);
  assert.equal(events.at(-1)?.bytesTransferred, 0);
});

class FakeNodeWebSocket {
  readyState = WebSocket.OPEN;
  /** The connection the gateway registered: bound requests accept replies only from it. */
  source?: WebSocket;
  calls: Array<{ method: string; params: Record<string, unknown> }> = [];

  constructor(
    private readonly handlers: {
      onExists?: (params: { path: string; root?: string; relPath?: string }) => {
        exists: boolean;
      };
      onRealpath?: (params: { path: string; root?: string; relPath?: string }) => {
        path: string;
      };
      onList?: (params: { path: string; root?: string; relPath?: string }) => {
        entries: Array<{ name: string; type: string; size?: number }>;
      };
      onReadBase64?: (params: { path: string; root?: string; relPath?: string }) => {
        content: string;
      };
      onStat?: (params: { path: string; root?: string; relPath?: string }) => {
        size: number;
        isFile: boolean;
        isDirectory: boolean;
        mtimeMs: number;
      };
      onReadChunk?: (params: {
        path: string;
        root?: string;
        relPath?: string;
        offset?: number;
        length?: number;
      }) => {
        content: string;
        size: number;
        offset: number;
        bytesRead: number;
        eof: boolean;
      };
    },
  ) {}

  private reply(id: string, ok: boolean, payload: unknown, error?: string) {
    handleNodeResponse(id, ok, payload, error, undefined, this.source);
  }

  send(raw: string) {
    const frame = JSON.parse(raw) as {
      id: string;
      method: string;
      params: {
        path?: string;
        root?: string;
        relPath?: string;
        offset?: number;
        length?: number;
      };
    };
    this.calls.push({ method: frame.method, params: frame.params as Record<string, unknown> });
    const handlerParams = {
      ...frame.params,
      path:
        frame.params.path ?? path.resolve(frame.params.root ?? '/', frame.params.relPath ?? '.'),
    };
    queueMicrotask(() => {
      if (frame.method === 'fs.exists') {
        this.reply(frame.id, true, this.handlers.onExists?.(handlerParams) ?? { exists: false });
        return;
      }
      if (frame.method === 'fs.realpath') {
        this.reply(
          frame.id,
          true,
          this.handlers.onRealpath?.(handlerParams) ?? { path: handlerParams.path },
        );
        return;
      }
      if (frame.method === 'fs.list') {
        this.reply(frame.id, true, this.handlers.onList?.(handlerParams) ?? { entries: [] });
        return;
      }
      if (frame.method === 'fs.stat') {
        this.reply(
          frame.id,
          true,
          this.handlers.onStat?.(handlerParams) ?? {
            size: 0,
            isFile: true,
            isDirectory: false,
            mtimeMs: 0,
          },
        );
        return;
      }
      if (frame.method === 'fs.readBase64') {
        try {
          this.reply(
            frame.id,
            true,
            this.handlers.onReadBase64?.(handlerParams) ?? { content: '' },
          );
        } catch (err) {
          this.reply(frame.id, false, null, err instanceof Error ? err.message : String(err));
        }
        return;
      }
      if (frame.method === 'fs.readChunk') {
        try {
          this.reply(
            frame.id,
            true,
            this.handlers.onReadChunk?.(handlerParams) ?? {
              content: '',
              size: 0,
              offset: handlerParams.offset ?? 0,
              bytesRead: 0,
              eof: true,
            },
          );
        } catch (err) {
          this.reply(frame.id, false, null, err instanceof Error ? err.message : String(err));
        }
        return;
      }
      if (frame.method === 'fs.hash') {
        this.reply(frame.id, true, { sha256: 'deadbeef', size: 0 });
        return;
      }
      this.reply(frame.id, false, null, `unexpected method ${frame.method}`);
    });
  }
}

test('remote slot paths preserve .git segments relative to the filesystem root', async (t) => {
  let observed: { root?: string; relPath?: string } | undefined;
  const fakeWs = new FakeNodeWebSocket({
    onExists: (params) => {
      observed = params;
      return { exists: false };
    },
  });
  registerNode('slot-path-machine', 123, fakeWs as any);
  t.after(() => unregisterByWs(fakeWs as any));

  await slotFileExists(
    {
      host: '203.0.113.12',
      machine: 'slot-path-machine',
      sshTarget: 'tester@203.0.113.12',
    },
    '/repo/.git/config',
  );

  assert.equal(observed?.root, path.parse('/repo/.git/config').root);
  assert.equal(observed?.relPath, path.join('repo', '.git', 'config'));
});

test('slotCopyDir skips escaping local symlinks instead of copying them into artifacts', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-slot-io-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const sourceDir = path.join(root, 'source');
  const destDir = path.join(root, 'dest');
  const externalDir = path.join(root, 'external');
  await mkdir(sourceDir, { recursive: true });
  await mkdir(externalDir, { recursive: true });
  await writeFile(path.join(sourceDir, 'kept.txt'), 'kept', 'utf-8');
  await writeFile(path.join(externalDir, 'outside.txt'), 'outside', 'utf-8');
  await symlink(externalDir, path.join(sourceDir, 'escape-link'));

  const copied = await slotCopyDir(
    { host: 'localhost', machine: 'test-machine', sshTarget: 'localhost' },
    sourceDir,
    destDir,
  );

  assert.equal(copied, 1);
  assert.equal(await readFile(path.join(destDir, 'kept.txt'), 'utf-8'), 'kept');
  assert.equal(existsSync(path.join(destDir, 'escape-link')), false);
  assert.equal(await readFile(path.join(externalDir, 'outside.txt'), 'utf-8'), 'outside');
});

test('capture replaces a read-only destination, as an inherited bundle copy is', async (t) => {
  // pr-complete run 4b1b02f3: the child's recipe.json was seeded 0400 from the parent's
  // retained bundle, the worker edited it, and capture failed with EACCES copyfile.
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-slot-io-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceDir = path.join(root, 'slot', 'artifacts');
  const destDir = path.join(root, 'orchestrator', 'artifacts');
  await mkdir(sourceDir, { recursive: true });
  await mkdir(destDir, { recursive: true });
  await writeFile(path.join(sourceDir, 'recipe.json'), '{"edited":true}', 'utf-8');
  await writeFile(path.join(destDir, 'recipe.json'), '{"inherited":true}', 'utf-8');
  await chmod(path.join(destDir, 'recipe.json'), 0o400);

  const copied = await slotCopyDir(
    { host: 'localhost', machine: 'test-machine', sshTarget: 'localhost' },
    sourceDir,
    destDir,
  );

  assert.equal(copied, 1);
  assert.equal(await readFile(path.join(destDir, 'recipe.json'), 'utf-8'), '{"edited":true}');
});

test('remote capture preserves a read-only destination until replacement bytes are verified', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'slot-copy-readonly-remote-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const content = Buffer.from('{"edited":true}');
  for (const forceChunked of [false, true]) {
    const destination = path.join(root, forceChunked ? 'chunked.json' : 'oneshot.json');
    await writeFile(destination, '{"inherited":true}');
    await chmod(destination, 0o400);
    let failRead = true;
    let failHash = forceChunked;
    const ctx = {
      host: 'remote.invalid',
      machine: 'readonly-capture',
      sshTarget: '',
      nodeRequest: async (method: string) => {
        if (method === 'fs.stat') return { size: content.length, isFile: true };
        if (method === 'fs.hash')
          return {
            sha256: failHash ? 'mismatch' : createHash('sha256').update(content).digest('hex'),
          };
        if (failRead) throw new Error('Source disappeared during capture');
        if (method === 'fs.readBase64') return { content: content.toString('base64') };
        if (method === 'fs.readChunk')
          return {
            content: content.toString('base64'),
            size: content.length,
            offset: 0,
            bytesRead: content.length,
            eof: true,
          };
        throw new Error(`Unexpected RPC ${method}`);
      },
    };
    await assert.rejects(
      slotCopyFile(ctx, '/task/recipe.json', destination, { forceChunked }),
      /Source disappeared during capture/,
    );
    assert.equal(await readFile(destination, 'utf8'), '{"inherited":true}');
    failRead = false;
    if (forceChunked) {
      await assert.rejects(
        slotCopyFile(ctx, '/task/recipe.json', destination, { forceChunked }),
        /Assembled sha256 .* !== remote/,
      );
      assert.equal(await readFile(destination, 'utf8'), '{"inherited":true}');
    }
    failHash = false;
    assert.equal(await slotCopyFile(ctx, '/task/recipe.json', destination, { forceChunked }), true);
    assert.deepEqual(await readFile(destination), content);
  }
});

test('slotCopyDir can skip excluded top-level files and directories', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-slot-io-exclude-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const sourceDir = path.join(root, 'source');
  const destDir = path.join(root, 'dest');
  await mkdir(path.join(sourceDir, 'recipe-runs'), { recursive: true });
  await writeFile(path.join(sourceDir, 'keep.json'), '{}', 'utf-8');
  await writeFile(path.join(sourceDir, 'diff-stat.json'), '{\"stale\":true}', 'utf-8');
  await writeFile(path.join(sourceDir, 'recipe-runs', 'old.json'), '{}', 'utf-8');

  await slotCopyDir(
    { host: 'localhost', machine: 'test-machine', sshTarget: 'localhost' },
    sourceDir,
    destDir,
    { excludeTopLevel: ['recipe-runs', 'diff-stat.json'] },
  );

  assert.equal(existsSync(path.join(destDir, 'keep.json')), true);
  assert.equal(existsSync(path.join(destDir, 'diff-stat.json')), false);
  assert.equal(existsSync(path.join(destDir, 'recipe-runs')), false);
});

test('slotCopyDir worker artifact policy preserves gateway-owned diff artifacts', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-slot-io-diff-policy-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const sourceDir = path.join(root, 'slot-artifacts');
  const destDir = path.join(root, 'gateway-artifacts');
  await mkdir(path.join(sourceDir, 'recipe-runs'), { recursive: true });
  await mkdir(path.join(sourceDir, 'harness-launch'), { recursive: true });
  await mkdir(path.join(sourceDir, 'harness-relaunch'), { recursive: true });
  await mkdir(path.join(sourceDir, 'runtime-launch', 'chrome-profile'), { recursive: true });
  await mkdir(path.join(sourceDir, 'runtime-relaunch', 'chrome-profile'), { recursive: true });
  await mkdir(path.join(sourceDir, 'runner-blockers'), { recursive: true });
  await mkdir(path.join(sourceDir, 'screenshots'), { recursive: true });
  await mkdir(path.join(sourceDir, 'packages'), { recursive: true });
  await mkdir(path.join(destDir, 'packages'), { recursive: true });
  await mkdir(destDir, { recursive: true });
  await writeFile(path.join(sourceDir, 'diff.txt'), 'worker diff', 'utf-8');
  await writeFile(path.join(sourceDir, 'diff-stat.json'), '{"source":"worker"}', 'utf-8');
  await writeFile(path.join(sourceDir, 'experiment-manifest.json'), '{"source":"worker"}', 'utf-8');
  await writeFile(
    path.join(sourceDir, 'packages', 'candidate.result-package.json'),
    '{"source":"worker"}',
    'utf-8',
  );
  await writeFile(
    path.join(sourceDir, 'packages', 'worker-note.json'),
    '{"source":"worker-note"}',
    'utf-8',
  );
  await writeFile(path.join(sourceDir, 'report.md'), 'worker report', 'utf-8');
  await writeFile(path.join(sourceDir, 'recipe-runs', 'stale.json'), '{}', 'utf-8');
  await writeFile(path.join(sourceDir, 'harness-launch', 'summary.json'), '{}', 'utf-8');
  await writeFile(path.join(sourceDir, 'harness-relaunch', 'summary.json'), '{}', 'utf-8');
  await writeFile(
    path.join(sourceDir, 'runtime-launch', 'chrome-profile', 'Preferences'),
    '{}',
    'utf-8',
  );
  await writeFile(
    path.join(sourceDir, 'runtime-relaunch', 'chrome-profile', 'Preferences'),
    '{}',
    'utf-8',
  );
  await writeFile(
    path.join(sourceDir, 'runner-blockers', 'review-launch.txt'),
    'pane failed',
    'utf-8',
  );
  await writeFile(path.join(sourceDir, 'screenshots', 'debug.png'), 'debug', 'utf-8');
  await mkdir(path.join(sourceDir, 'recipe-harness', 'source', 'checkout'), { recursive: true });
  await mkdir(path.join(sourceDir, 'recipe-harness', 'verify'), { recursive: true });
  await writeFile(
    path.join(sourceDir, 'recipe-harness', 'source', 'checkout', 'SKILL.md'),
    'harness source',
    'utf-8',
  );
  await writeFile(
    path.join(sourceDir, 'recipe-harness', 'verify', 'summary.json'),
    '{"ok":true}',
    'utf-8',
  );
  await writeFile(path.join(destDir, 'diff.txt'), 'gateway diff', 'utf-8');
  await writeFile(path.join(destDir, 'diff-stat.json'), '{"source":"gateway"}', 'utf-8');
  await writeFile(path.join(destDir, 'experiment-manifest.json'), '{"source":"gateway"}', 'utf-8');
  await writeFile(
    path.join(destDir, 'packages', 'candidate.result-package.json'),
    '{"source":"gateway"}',
    'utf-8',
  );

  await slotCopyDir(
    { host: 'localhost', machine: 'test-machine', sshTarget: 'localhost' },
    sourceDir,
    destDir,
    {
      excludeTopLevel: [...WORKER_ARTIFACT_COPY_EXCLUDES],
      excludeRelativePaths: [...WORKER_ARTIFACT_COPY_RELATIVE_EXCLUDES],
    },
  );

  assert.equal(await readFile(path.join(destDir, 'diff.txt'), 'utf-8'), 'gateway diff');
  assert.equal(
    await readFile(path.join(destDir, 'diff-stat.json'), 'utf-8'),
    '{"source":"gateway"}',
  );
  assert.equal(
    await readFile(path.join(destDir, 'experiment-manifest.json'), 'utf-8'),
    '{"source":"gateway"}',
  );
  assert.equal(
    await readFile(path.join(destDir, 'packages', 'candidate.result-package.json'), 'utf-8'),
    '{"source":"gateway"}',
  );
  assert.equal(
    await readFile(path.join(destDir, 'packages', 'worker-note.json'), 'utf-8'),
    '{"source":"worker-note"}',
  );
  assert.equal(await readFile(path.join(destDir, 'report.md'), 'utf-8'), 'worker report');
  assert.equal(existsSync(path.join(destDir, 'recipe-harness', 'source')), false);
  assert.equal(
    await readFile(path.join(destDir, 'recipe-harness', 'verify', 'summary.json'), 'utf-8'),
    '{"ok":true}',
  );
  assert.equal(existsSync(path.join(destDir, 'recipe-runs')), false);
  assert.equal(existsSync(path.join(destDir, 'harness-launch')), false);
  assert.equal(existsSync(path.join(destDir, 'harness-relaunch')), false);
  assert.equal(existsSync(path.join(destDir, 'runtime-launch')), false);
  assert.equal(existsSync(path.join(destDir, 'runtime-relaunch')), false);
  assert.equal(existsSync(path.join(destDir, 'runner-blockers')), false);
  assert.equal(existsSync(path.join(destDir, 'screenshots')), false);
});

test('slotCopyDir rejects remote symlinked roots before recursive copy', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-slot-io-remote-'));
  const destDir = path.join(root, 'dest');
  const remoteDir = '/repo/artifacts/recipe-runs/linked-run';
  const fakeWs = new FakeNodeWebSocket({
    onExists: () => ({ exists: true }),
    onRealpath: ({ path: requestedPath }) => {
      if (requestedPath === remoteDir) return { path: '/outside/linked-run' };
      if (requestedPath === path.dirname(remoteDir)) return { path: '/repo/artifacts/recipe-runs' };
      return { path: requestedPath };
    },
  });
  registerNode('remote-machine', 123, fakeWs as any);

  t.after(async () => {
    unregisterByWs(fakeWs as any);
    await rm(root, { recursive: true, force: true });
  });

  await assert.rejects(
    () =>
      slotCopyDir(
        { host: '203.0.113.10', machine: 'remote-machine', sshTarget: 'tester@203.0.113.10' },
        remoteDir,
        destDir,
      ),
    /refuses symlinked root/,
  );
  assert.equal(existsSync(destDir), false);
});

test('slotCopyDir reports the remote file path on per-file copy failure', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-slot-io-remote-copy-fail-'));
  const destDir = path.join(root, 'dest');
  const remoteDir = '/repo/artifacts';
  const failingPath = '/repo/artifacts/blocked.txt';
  const fakeWs = new FakeNodeWebSocket({
    onExists: () => ({ exists: true }),
    onRealpath: ({ path: requestedPath }) => ({ path: requestedPath }),
    onList: () => ({ entries: [{ name: 'blocked.txt', type: 'file', size: 10 }] }),
    onReadBase64: ({ path: requestedPath }) => {
      if (requestedPath === failingPath) throw new Error('EACCES');
      return { content: '' };
    },
  });
  registerNode('remote-copy-fail-machine', 123, fakeWs as any);

  t.after(async () => {
    unregisterByWs(fakeWs as any);
    await rm(root, { recursive: true, force: true });
  });

  await assert.rejects(
    () =>
      slotCopyDir(
        {
          host: '203.0.113.11',
          machine: 'remote-copy-fail-machine',
          sshTarget: 'tester@203.0.113.11',
        },
        remoteDir,
        destDir,
      ),
    (err) =>
      err instanceof SlotCopyDirEntryError &&
      err.sourcePath === failingPath &&
      /EACCES/.test(err.message),
  );
});

for (const chunked of [false, true])
  test(`slotCopyDir preserves typed transport for ${chunked ? 'chunked' : 'small'} artifacts`, async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), 'slot-copy-reconnect-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const lost = chunked
      ? new NodeRpcTimeoutError('copy-node', 60_000)
      : new NodeTransportUnavailableError('copy-node', 'disconnected', 'connection lost');
    const size = chunked ? 300_000 : 2;
    const io = {
      host: 'remote.invalid',
      machine: 'copy-node',
      sshTarget: '',
      nodeRequest: async (method: string, params: unknown) => {
        if (method === 'fs.exists') return { exists: true };
        if (method === 'fs.lstat') return { isDirectory: true, isSymbolicLink: false };
        if (method === 'fs.realpath') {
          assert(params && typeof params === 'object' && 'root' in params && 'relPath' in params);
          assert.equal(typeof params.root, 'string');
          assert.equal(typeof params.relPath, 'string');
          if (typeof params.root !== 'string' || typeof params.relPath !== 'string')
            throw new Error('Invalid fixture path');
          return { path: path.resolve(params.root, params.relPath) };
        }
        if (method === 'fs.list') return { entries: [{ name: 'report.md', type: 'file', size }] };
        if (method === 'fs.stat') return { size, isFile: true };
        if (method === 'fs.readBase64' || method === 'fs.readChunk') throw lost;
        throw new Error(`Unexpected copy RPC ${method}`);
      },
    };
    await assert.rejects(
      slotCopyDir(io, '/task/artifacts', root),
      (error: unknown) => error === lost,
    );
  });

test('a chunked copy resumes on the reconnected node when the node restarts mid-transfer', async (t) => {
  // Run 8cff6e80: the macpro node restarted after 3 of 8 chunks of a 3745393-byte still.
  const root = await mkdtemp(path.join(tmpdir(), 'slot-copy-node-restart-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const content = Buffer.alloc(3_745_393, 7);
  const restartAt = 3 * 512 * 1024;
  let restarted = false;
  const reads: Array<{ offset: number; bound: boolean }> = [];
  const io = {
    host: 'remote.invalid',
    machine: 'restarting-node',
    sshTarget: '',
    nodeRequest: async (
      method: string,
      params: unknown,
      options?: { timeout?: number; requireSameConnection?: boolean },
    ) => {
      if (method === 'fs.stat') return { size: content.length, isFile: true };
      if (method === 'fs.hash')
        return { sha256: createHash('sha256').update(content).digest('hex') };
      if (method !== 'fs.readChunk') throw new Error(`Unexpected copy RPC ${method}`);
      assert(params && typeof params === 'object' && 'offset' in params && 'length' in params);
      const { offset, length } = params;
      if (typeof offset !== 'number' || typeof length !== 'number')
        throw new Error('Invalid chunk fixture');
      reads.push({ offset, bound: options?.requireSameConnection === true });
      if (offset === restartAt && !restarted) {
        restarted = true;
        throw new NodeTransportUnavailableError(
          'restarting-node',
          'disconnected',
          'Node restarting-node connection closed before it replied',
        );
      }
      const chunk = content.subarray(offset, offset + length);
      return {
        content: chunk.toString('base64'),
        size: content.length,
        offset,
        bytesRead: chunk.length,
        eof: offset + chunk.length >= content.length,
      };
    },
  };
  const destination = path.join(root, 'still.png');

  await slotCopyFile(io, '/task/artifacts/still.png', destination, { forceChunked: true });

  assert.deepEqual(await readFile(destination), content);
  assert.deepEqual(
    reads.filter((read) => read.offset === restartAt).length,
    2,
    'the interrupted range is read again, from the same offset',
  );
  assert.ok(
    reads.every((read) => read.bound),
    'chunk reads are bound to their connection',
  );
});

test('a registered node that restarts mid-copy is waited for and the range is read on its new connection', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'slot-copy-registered-restart-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const machine = 'registered-restart-machine';
  const content = Buffer.alloc(3_745_393, 9);
  const restartAt = 3 * 512 * 1024;
  const chunk = (params: { offset?: number; length?: number }) => {
    const offset = params.offset ?? 0;
    const slice = content.subarray(offset, offset + (params.length ?? 0));
    return {
      content: slice.toString('base64'),
      size: content.length,
      offset,
      bytesRead: slice.length,
      eof: offset + slice.length >= content.length,
    };
  };
  const stat = () => ({ size: content.length, isFile: true, isDirectory: false, mtimeMs: 1 });
  const next = new FakeNodeWebSocket({ onStat: stat, onReadChunk: chunk });
  const first = new FakeNodeWebSocket({
    onStat: stat,
    onReadChunk: (params) => {
      if (params.offset === restartAt) {
        // The node restarts: the server's close handler runs, then the new process connects.
        failRequestsBoundTo(first.source!);
        unregisterByWs(first.source!);
        setTimeout(() => {
          registerNode(machine, 2, next as any);
          next.source = getNode(machine)!.ws;
        }, 50);
      }
      return chunk(params);
    },
  });
  registerNode(machine, 1, first as any);
  first.source = getNode(machine)!.ws;
  t.after(() => {
    unregisterByWs(first as any);
    unregisterByWs(next as any);
  });
  const destination = path.join(root, 'still.png');

  await slotCopyFile(
    { host: '203.0.113.21', machine, sshTarget: 't@203.0.113.21' },
    '/task/artifacts/still.png',
    destination,
    { forceChunked: true, verifyRemoteHash: false },
  );

  assert.deepEqual(await readFile(destination), content);
  const reads = (socket: FakeNodeWebSocket) =>
    socket.calls.filter((call) => call.method === 'fs.readChunk').map((call) => call.params.offset);
  assert.deepEqual(reads(first), [0, 512 * 1024, 1024 * 1024, restartAt]);
  assert.equal(reads(next)[0], restartAt, 'the new connection resumes at the interrupted offset');
});

test('slotCopyDir local path forwards per-file failures to onEntryFailure and keeps copying', async (t) => {
  // chmod-based EACCES is a no-op for uid 0; skip when running as root so the
  // assertion does not falsely pass via the bypass branch.
  if (process.getuid?.() === 0) {
    t.skip('cannot exercise EACCES as root');
    return;
  }
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-slot-io-local-onfail-'));
  const sourceDir = path.join(root, 'source');
  const destDir = path.join(root, 'dest');
  await mkdir(sourceDir, { recursive: true });
  await writeFile(path.join(sourceDir, 'a.txt'), 'a', 'utf-8');
  const blockedPath = path.join(sourceDir, 'blocked.bin');
  await writeFile(blockedPath, 'b', 'utf-8');
  await writeFile(path.join(sourceDir, 'c.txt'), 'c', 'utf-8');
  await chmod(blockedPath, 0o000);

  t.after(async () => {
    await chmod(blockedPath, 0o644).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  const failures: SlotCopyDirEntryError[] = [];
  const copied = await slotCopyDir(
    { host: 'localhost', machine: 'test-machine', sshTarget: 'localhost' },
    sourceDir,
    destDir,
    {
      onEntryFailure: (err) => {
        failures.push(err);
      },
    },
  );

  assert.equal(copied, 2);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].sourcePath, blockedPath);
  assert(failures[0] instanceof SlotCopyDirEntryError);
  assert.equal(await readFile(path.join(destDir, 'a.txt'), 'utf-8'), 'a');
  assert.equal(await readFile(path.join(destDir, 'c.txt'), 'utf-8'), 'c');
  assert.equal(existsSync(path.join(destDir, 'blocked.bin')), false);
});

test('slotCopyDir local path keeps copying after a nested per-file failure', async (t) => {
  if (process.getuid?.() === 0) {
    t.skip('cannot exercise EACCES as root');
    return;
  }
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-slot-io-local-onfail-nested-'));
  const sourceDir = path.join(root, 'source');
  const subDir = path.join(sourceDir, 'sub');
  const destDir = path.join(root, 'dest');
  await mkdir(subDir, { recursive: true });
  await writeFile(path.join(sourceDir, 'top.txt'), 'top', 'utf-8');
  const blockedNested = path.join(subDir, 'blocked.bin');
  await writeFile(blockedNested, 'b', 'utf-8');
  await writeFile(path.join(subDir, 'sibling.txt'), 'sibling', 'utf-8');
  await chmod(blockedNested, 0o000);

  t.after(async () => {
    await chmod(blockedNested, 0o644).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  const failures: SlotCopyDirEntryError[] = [];
  const copied = await slotCopyDir(
    { host: 'localhost', machine: 'test-machine', sshTarget: 'localhost' },
    sourceDir,
    destDir,
    {
      onEntryFailure: (err) => {
        failures.push(err);
      },
    },
  );

  assert.equal(copied, 2);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].sourcePath, blockedNested);
  assert.equal(await readFile(path.join(destDir, 'top.txt'), 'utf-8'), 'top');
  assert.equal(await readFile(path.join(destDir, 'sub', 'sibling.txt'), 'utf-8'), 'sibling');
  assert.equal(existsSync(path.join(destDir, 'sub', 'blocked.bin')), false);
});

// A copied recipe-perps tree: in-root file and directory links beside links that
// escape, dangle, or loop back onto an ancestor.
async function linkedArtifactTree(
  t: test.TestContext,
): Promise<{ sourceDir: string; destDir: string }> {
  const base = realpathSync(await mkdtemp(path.join(tmpdir(), 'farmslot-slot-io-links-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const sourceDir = path.join(base, 'artifacts');
  await mkdir(path.join(sourceDir, 'actions'), { recursive: true });
  await mkdir(path.join(sourceDir, 'shared'), { recursive: true });
  await writeFile(path.join(base, 'outside.txt'), 'outside');
  await writeFile(path.join(sourceDir, 'actions/run.ts'), 'export const x: number = 1;\n');
  await symlink('run.ts', path.join(sourceDir, 'actions/run.mjs'));
  await writeFile(path.join(sourceDir, 'shared/a.txt'), 'a');
  await symlink('shared', path.join(sourceDir, 'alias'));
  await symlink('..', path.join(sourceDir, 'shared/up'));
  await symlink('../outside.txt', path.join(sourceDir, 'leak.txt'));
  await symlink('missing.ts', path.join(sourceDir, 'gone.mjs'));
  return { sourceDir, destDir: path.join(base, 'dest') };
}

async function assertLinkedTreeCopied(destDir: string, copied: number): Promise<void> {
  assert.equal(copied, 4);
  assert.equal(
    await readFile(path.join(destDir, 'actions/run.mjs'), 'utf-8'),
    'export const x: number = 1;\n',
  );
  assert.equal(
    await readFile(path.join(destDir, 'actions/run.ts'), 'utf-8'),
    'export const x: number = 1;\n',
  );
  assert.equal(await readFile(path.join(destDir, 'alias/a.txt'), 'utf-8'), 'a');
  assert.equal(await readFile(path.join(destDir, 'shared/a.txt'), 'utf-8'), 'a');
  for (const skipped of ['leak.txt', 'gone.mjs', 'shared/up', 'alias/up'])
    assert.equal(existsSync(path.join(destDir, skipped)), false, skipped);
}

function skippedByPath(skipped: SlotCopyDirSkippedLink[], sourceDir: string) {
  return Object.fromEntries(
    skipped.map((link) => [path.relative(sourceDir, link.sourcePath), link.reason]),
  );
}

test('slotCopyDir local path copies in-root links and skips escaping, dangling, and looping ones', async (t) => {
  const { sourceDir, destDir } = await linkedArtifactTree(t);
  const skipped: SlotCopyDirSkippedLink[] = [];

  const copied = await slotCopyDir(
    { host: 'localhost', machine: 'test-machine', sshTarget: 'localhost' },
    sourceDir,
    destDir,
    { onSkippedLink: (link) => skipped.push(link) },
  );

  await assertLinkedTreeCopied(destDir, copied);
  const reasons = skippedByPath(skipped, sourceDir);
  assert.deepEqual(Object.keys(reasons).sort(), ['alias/up', 'gone.mjs', 'leak.txt', 'shared/up']);
  assert.match(reasons['leak.txt']!, /resolves to .*outside\.txt, outside .*artifacts$/);
  assert.equal(reasons['gone.mjs'], 'its target does not resolve (ENOENT)');
  assert.match(reasons['alias/up']!, /loops back to .*artifacts$/);
});

test('slotCopyDir remote path copies in-root links and skips escaping and looping ones', async (t) => {
  const { sourceDir, destDir } = await linkedArtifactTree(t);
  // The node agent's fs semantics over the same tree: fs.list reports a link as
  // its target's type and drops a dangling one; fs.stat is lstat; reads refuse a
  // final-component symlink.
  const fakeWs = new FakeNodeWebSocket({
    onExists: ({ path: requested }) => ({ exists: existsSync(requested) }),
    onRealpath: ({ path: requested }) => ({ path: realpathSync(requested) }),
    onList: ({ path: requested }) => ({
      entries: readdirSync(requested).flatMap((name) => {
        const info = (() => {
          try {
            return statSync(path.join(requested, name));
          } catch {
            return null;
          }
        })();
        if (!info) return [];
        return [
          info.isDirectory()
            ? { name, type: 'directory' }
            : { name, type: 'file', size: info.size },
        ];
      }),
    }),
    onStat: ({ path: requested }) => {
      const info = lstatSync(requested);
      return {
        size: info.size,
        isFile: info.isFile(),
        isDirectory: info.isDirectory(),
        mtimeMs: 0,
      };
    },
    onReadBase64: ({ path: requested }) => {
      const fd = openSync(requested, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        return { content: readFileSync(fd).toString('base64') };
      } finally {
        closeSync(fd);
      }
    },
  });
  registerNode('remote-links-machine', 123, fakeWs as any);
  t.after(() => unregisterByWs(fakeWs as any));
  const skipped: SlotCopyDirSkippedLink[] = [];

  const copied = await slotCopyDir(
    { host: '203.0.113.13', machine: 'remote-links-machine', sshTarget: 'tester@203.0.113.13' },
    sourceDir,
    destDir,
    { onSkippedLink: (link) => skipped.push(link) },
  );

  await assertLinkedTreeCopied(destDir, copied);
  const reasons = skippedByPath(skipped, sourceDir);
  assert.deepEqual(Object.keys(reasons).sort(), ['alias/up', 'leak.txt', 'shared/up']);
  assert.match(reasons['leak.txt']!, /resolves to .*outside\.txt, outside .*artifacts$/);
  assert.match(reasons['shared/up']!, /loops back to .*artifacts$/);
});

test('remote slotCopyFile uses one-shot fs.readBase64 below the small-file threshold', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'farmslot-slot-copy-small-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dest = path.join(dir, 'out.bin');
  const payload = Buffer.from('hello-small');
  const fakeWs = new FakeNodeWebSocket({
    onStat: () => ({ size: payload.byteLength, isFile: true, isDirectory: false, mtimeMs: 1 }),
    onReadBase64: () => ({ content: payload.toString('base64') }),
  });
  registerNode('copy-small-machine', 1, fakeWs as any);
  t.after(() => unregisterByWs(fakeWs as any));

  await slotCopyFile(
    { host: '203.0.113.9', machine: 'copy-small-machine', sshTarget: 't@203.0.113.9' },
    '/remote/small.bin',
    dest,
  );

  assert.equal(await readFile(dest, 'utf-8'), 'hello-small');
  assert.ok(fakeWs.calls.some((c) => c.method === 'fs.readBase64'));
  assert.equal(
    fakeWs.calls.filter((c) => c.method === 'fs.readChunk').length,
    0,
    'small files must not use chunked path',
  );
});

test('remote slotCopyFile uses chunked fs.readChunk above the small-file threshold', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'farmslot-slot-copy-large-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dest = path.join(dir, 'out.bin');
  // 3 * 100 bytes with a tiny threshold forces multi-chunk without huge fixtures.
  const payload = Buffer.alloc(300, 7);
  const fakeWs = new FakeNodeWebSocket({
    onStat: () => ({ size: payload.byteLength, isFile: true, isDirectory: false, mtimeMs: 1 }),
    onReadChunk: (params) => {
      const offset = params.offset ?? 0;
      const length = params.length ?? 0;
      const slice = payload.subarray(offset, offset + length);
      return {
        content: slice.toString('base64'),
        size: payload.byteLength,
        offset,
        bytesRead: slice.byteLength,
        eof: offset + slice.byteLength >= payload.byteLength,
      };
    },
  });
  registerNode('copy-large-machine', 1, fakeWs as any);
  fakeWs.source = getNode('copy-large-machine')!.ws;
  t.after(() => unregisterByWs(fakeWs as any));

  const events: unknown[] = [];
  setFileTransferBroadcast((_e, payload) => events.push(payload));
  t.after(() => setFileTransferBroadcast(() => {}));

  await slotCopyFile(
    { host: '203.0.113.9', machine: 'copy-large-machine', sshTarget: 't@203.0.113.9' },
    '/remote/large.bin',
    dest,
    {
      forceChunked: true,
      smallFileThresholdBytes: 50,
      phase: 'mirror',
      label: 'large.bin',
      verifyRemoteHash: false,
    },
  );

  assert.deepEqual(await readFile(dest), payload);
  assert.ok(fakeWs.calls.some((c) => c.method === 'fs.readChunk'));
  assert.equal(
    fakeWs.calls.filter((c) => c.method === 'fs.readBase64').length,
    0,
    'large files must not use one-shot readBase64',
  );
  assert.ok(events.length >= 3, `expected progress events, got ${events.length}`);
});

test('slotReadFileBuffer preserves bounded root/relPath for remote reads', async (t) => {
  const payload = Buffer.alloc(80, 3);
  const fakeWs = new FakeNodeWebSocket({
    onStat: (params) => {
      assert.equal(params.root, '/repo/artifacts');
      assert.equal(params.relPath, 'shots/after.mp4');
      assert.notEqual(params.root, '/');
      return {
        size: payload.byteLength,
        isFile: true,
        isDirectory: false,
        mtimeMs: 1,
      };
    },
    onReadBase64: (params) => {
      assert.equal(params.root, '/repo/artifacts');
      assert.equal(params.relPath, 'shots/after.mp4');
      return { content: payload.toString('base64') };
    },
  });
  registerNode('read-buffer-root-machine', 1, fakeWs as any);
  t.after(() => unregisterByWs(fakeWs as any));

  const transports: Array<{ mode: string; root?: string; relPath?: string }> = [];
  const buf = await slotReadFileBuffer(
    {
      host: '203.0.113.9',
      machine: 'read-buffer-root-machine',
      sshTarget: 't@203.0.113.9',
    },
    '/repo/artifacts/shots/after.mp4',
    {
      root: '/repo/artifacts',
      relPath: 'shots/after.mp4',
      maxBytes: 1024,
      onTransport: (info) => transports.push(info),
    },
  );

  assert.deepEqual(buf, payload);
  assert.equal(transports[0]?.mode, 'oneshot');
  assert.equal(transports[0]?.root, '/repo/artifacts');
  assert.equal(transports[0]?.relPath, 'shots/after.mp4');
  assert.ok(fakeWs.calls.every((c) => c.params.root === '/repo/artifacts'));
  assert.ok(fakeWs.calls.every((c) => c.params.root !== '/'));
});

test('slotReadFileBuffer chunked path reports readChunkCount and bounded root', async (t) => {
  const { FILE_TRANSFER_CHUNK_MAX_BYTES } = await import('@farmslot/protocol');
  // Two full chunks so readChunkCount is observably multi-RPC (not size-inferred).
  const payload = Buffer.alloc(FILE_TRANSFER_CHUNK_MAX_BYTES * 2 + 32, 9);
  const fakeWs = new FakeNodeWebSocket({
    onStat: (params) => {
      assert.equal(params.root, '/repo');
      assert.equal(params.relPath, 'large.bin');
      return {
        size: payload.byteLength,
        isFile: true,
        isDirectory: false,
        mtimeMs: 1,
      };
    },
    onReadChunk: (params) => {
      assert.equal(params.root, '/repo');
      assert.equal(params.relPath, 'large.bin');
      const offset = params.offset ?? 0;
      const length = params.length ?? 0;
      const slice = payload.subarray(offset, offset + length);
      return {
        content: slice.toString('base64'),
        size: payload.byteLength,
        offset,
        bytesRead: slice.byteLength,
        eof: offset + slice.byteLength >= payload.byteLength,
      };
    },
  });
  registerNode('read-buffer-chunk-machine', 1, fakeWs as any);
  fakeWs.source = getNode('read-buffer-chunk-machine')!.ws;
  t.after(() => unregisterByWs(fakeWs as any));

  let transport: { mode: string; readChunkCount: number; root?: string } | undefined;
  const buf = await slotReadFileBuffer(
    {
      host: '203.0.113.9',
      machine: 'read-buffer-chunk-machine',
      sshTarget: 't@203.0.113.9',
    },
    '/repo/large.bin',
    {
      root: '/repo',
      relPath: 'large.bin',
      forceChunked: true,
      maxBytes: payload.byteLength + 1,
      onTransport: (info) => {
        transport = info;
      },
    },
  );

  assert.deepEqual(buf, payload);
  assert.equal(transport?.mode, 'chunked');
  assert.ok((transport?.readChunkCount ?? 0) >= 2);
  assert.equal(transport?.root, '/repo');
  assert.ok(fakeWs.calls.filter((c) => c.method === 'fs.readChunk').length >= 2);
});

test('directory acquisition defers media before writes on both local and remote transports', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'slot-copy-admission-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'source');
  await mkdir(source);
  await writeFile(path.join(source, 'report.md'), 'report');
  await writeFile(path.join(source, 'capture.mp4'), 'video');
  const beforeCopy = async (_source: string, destination: string) => !destination.endsWith('.mp4');
  const local = { host: 'localhost', machine: 'local', sshTarget: '' };
  const localTarget = path.join(dir, 'local');
  assert.equal(await slotCopyDir(local, source, localTarget, { beforeCopy }), 1);
  assert.equal(await readFile(path.join(localTarget, 'report.md'), 'utf8'), 'report');
  assert.equal(existsSync(path.join(localTarget, 'capture.mp4')), false);
  const remote = {
    host: 'remote.invalid',
    machine: 'remote-admission',
    sshTarget: '',
    nodeRequest: async (method: string, input: unknown) => {
      const params = input as { root: string; relPath: string };
      if (method === 'fs.exists') return { exists: true };
      if (method === 'fs.realpath') return { path: path.resolve(params.root, params.relPath) };
      if (method === 'fs.list')
        return {
          entries: [
            { name: 'report.md', type: 'file', size: 6 },
            { name: 'capture.mp4', type: 'file', size: 5 },
          ],
        };
      assert.ok(!params.relPath.endsWith('.mp4'), 'deferred media never enters transport');
      if (method === 'fs.stat') return { size: 6, isFile: true };
      if (method === 'fs.readBase64') return { content: Buffer.from('report').toString('base64') };
      throw new Error(`Unexpected RPC ${method}`);
    },
  };
  const remoteTarget = path.join(dir, 'remote');
  assert.equal(await slotCopyDir(remote, '/source', remoteTarget, { beforeCopy }), 1);
  assert.equal(await readFile(path.join(remoteTarget, 'report.md'), 'utf8'), 'report');
  assert.equal(existsSync(path.join(remoteTarget, 'capture.mp4')), false);
});

test('admitted byte limits refuse local overflow and remote growth before excess bytes are written', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'slot-copy-bound-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'video');
  await writeFile(source, 'grown');
  const destination = path.join(dir, 'destination');
  await assert.rejects(
    slotCopyFile({ host: 'localhost', machine: 'local', sshTarget: '' }, source, destination, {
      maxBytes: 4,
    }),
    { code: 'EFBIG', message: /admitted byte capacity/ },
  );
  assert.equal(existsSync(destination), false);
  const remote = {
    host: 'remote.invalid',
    machine: 'remote-bound',
    sshTarget: '',
    nodeRequest: async (method: string) => {
      if (method === 'fs.stat') return { size: 3, isFile: true };
      if (method === 'fs.readChunk')
        return {
          content: Buffer.from('grown').toString('base64'),
          bytesRead: 5,
          eof: true,
          totalSize: 5,
        };
      throw new Error(`Unexpected RPC ${method}`);
    },
  };
  await assert.rejects(
    slotCopyFile(remote, '/video', destination, { maxBytes: 4, verifyRemoteHash: false }),
    { code: 'EFBIG', message: /admitted byte capacity/ },
  );
  if (existsSync(destination)) assert.ok((await readFile(destination)).length <= 4);
});

// The partial's write stream opens asynchronously. On a loaded runner a copy refused on its first
// chunk rejected and removed the partial before that open ran; the late open then recreated it, or
// failed with ENOENT once the test's directory was gone ("asynchronous activity after the test").
test('a copy refused on its first chunk settles its partial file before rejecting', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'slot-copy-partial-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const destination = path.join(dir, 'destination');
  // Hold the stream's open until after the copy's own cleanup, as a busy thread pool can.
  const realOpen = fs.open;
  t.mock.method(fs, 'open', (...args: Parameters<typeof fs.open>) => {
    setTimeout(() => realOpen(...args), 50);
  });
  const remote = {
    host: 'remote.invalid',
    machine: 'remote-partial',
    sshTarget: '',
    nodeRequest: async (method: string) => {
      if (method === 'fs.stat') return { size: 3, isFile: true };
      if (method === 'fs.readChunk')
        return {
          content: Buffer.from('grown').toString('base64'),
          bytesRead: 5,
          eof: true,
          totalSize: 5,
        };
      throw new Error(`Unexpected RPC ${method}`);
    },
  };
  await assert.rejects(
    slotCopyFile(remote, '/video', destination, { maxBytes: 4, verifyRemoteHash: false }),
    { code: 'EFBIG' },
  );
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(existsSync(`${destination}.farmslot-partial`), false);
});

test('local slot writes expand execution-host home paths for runner sentinels', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'slot-home-write-'));
  const originalHome = process.env.HOME;
  try {
    process.env.HOME = root;
    await slotWriteFiles(
      { host: 'localhost', machine: 'local', sshTarget: '' },
      '~/runner-state/.observability/sent',
      [{ path: 'prompt.json', content: Buffer.from('receipt').toString('base64') }],
    );
    assert.equal(
      await readFile(path.join(root, 'runner-state/.observability/sent/prompt.json'), 'utf8'),
      'receipt',
    );
  } finally {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    await rm(root, { recursive: true, force: true });
  }
});

// Arthur 11-02: heavy writes stop at a free-space floor (default 50 GB) before any byte lands.
test('a slot copy below the free-space floor writes nothing', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-slot-io-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = process.env.FARMSLOT_HEAVY_WRITE_FLOOR_GB;
  process.env.FARMSLOT_HEAVY_WRITE_FLOOR_GB = '100000000';
  t.after(() => {
    if (previous === undefined) delete process.env.FARMSLOT_HEAVY_WRITE_FLOOR_GB;
    else process.env.FARMSLOT_HEAVY_WRITE_FLOOR_GB = previous;
  });
  const source = path.join(root, 'source');
  await mkdir(source);
  await writeFile(path.join(source, 'report.md'), 'report');
  const ctx = { host: 'localhost', machine: 'test-machine', sshTarget: 'localhost' };

  await assert.rejects(
    slotCopyDir(ctx, source, path.join(root, 'mirror')),
    /under the 100000000\.0 GB floor/,
  );
  await assert.rejects(
    slotCopyFile(ctx, path.join(source, 'report.md'), path.join(root, 'archive/report.md')),
    /under the 100000000\.0 GB floor/,
  );
  assert.equal(existsSync(path.join(root, 'mirror')), false);
  assert.equal(existsSync(path.join(root, 'archive')), false);
});

test('an optional remote read is absent exactly when the existence check would be false', async () => {
  const fault = (code: string) => Object.assign(new Error(code), { code });
  const calls: string[] = [];
  const remote = (read: () => unknown, exists: boolean) => ({
    host: 'optional-read.invalid',
    machine: 'optional-read-fixture',
    sshTarget: '',
    nodeRequest: async (method: string) => {
      calls.push(method);
      if (method === 'fs.read') return read();
      if (method === 'fs.exists') return { exists };
      throw new Error(`unexpected ${method}`);
    },
  });
  const content = remote(() => ({ content: 'ok' }), true);
  assert.equal(await slotReadFileIfExists(content, '/t/f.json'), 'ok');
  assert.deepEqual(calls.splice(0), ['fs.read']);
  const missing = remote(() => Promise.reject(fault('ENOENT')), false);
  assert.equal(await slotReadFileIfExists(missing, '/t/f.json'), null);
  assert.deepEqual(calls.splice(0), ['fs.read']);
  // fs.read refuses a dangling final symlink (EACCES) that fs.exists reports absent.
  const dangling = remote(() => Promise.reject(fault('EACCES')), false);
  assert.equal(await slotReadFileIfExists(dangling, '/t/f.json'), null);
  assert.deepEqual(calls.splice(0), ['fs.read', 'fs.exists']);
  const refused = remote(() => Promise.reject(fault('EACCES')), true);
  await assert.rejects(slotReadFileIfExists(refused, '/t/f.json'), /EACCES/);
  const down = remote(
    () =>
      Promise.reject(
        new NodeTransportUnavailableError('optional-read-fixture', 'disconnected', 'node gone'),
      ),
    true,
  );
  await assert.rejects(slotReadFileIfExists(down, '/t/f.json'), NodeTransportUnavailableError);
});

test('slotWriteFiles splits oversized batches and chunks oversized single files under the 1 MiB node-link WS frame cap', async () => {
  const frames: Array<{ method: string; params: Record<string, unknown>; bytes: number }> = [];
  const ctx = {
    host: 'remote.invalid',
    machine: 'ws-frame-cap-fixture',
    sshTarget: '',
    nodeRequest: async (method: string, input: unknown) => {
      const params = input as Record<string, unknown>;
      const wire = JSON.stringify({ type: 'req', id: 'gw-9999-1700000000000', method, params });
      const bytes = Buffer.byteLength(wire);
      assert.ok(
        bytes <= NODE_LINK_LIMITS.frameBytes,
        `${method} wire frame (${bytes} B) exceeded NODE_LINK_LIMITS.frameBytes (${NODE_LINK_LIMITS.frameBytes} B)`,
      );
      frames.push({ method, params, bytes });
      if (method === 'fs.writeChunk') {
        const content = String(params.content ?? '');
        return { ok: true, bytesWritten: Buffer.from(content, 'base64').byteLength };
      }
      return { ok: true };
    },
  };

  // Case 1: multiple medium files whose combined base64 JSON exceeds 1 MiB
  const chunkContent = Buffer.alloc(300 * 1024, 0x61).toString('base64');
  await slotWriteFiles(ctx, '/remote/support/.incoming/abc', [
    { path: 'a.txt', content: chunkContent, mode: 0o644 },
    { path: 'b.txt', content: chunkContent, mode: 0o644 },
    { path: 'c.txt', content: chunkContent, mode: 0o644 },
  ]);
  const batchCalls = frames.filter((f) => f.method === 'fs.writeFiles');
  assert.ok(batchCalls.length >= 2, 'multi-file payload > 1 MiB must split across fs.writeFiles');
  assert.deepEqual(
    batchCalls.flatMap((f) => (f.params.files as Array<{ path: string }>).map((e) => e.path)),
    ['a.txt', 'b.txt', 'c.txt'],
  );

  // Case 2: a single file whose base64 exceeds 1 MiB falls back to mkdir + chunked fs.writeChunk
  frames.length = 0;
  const bigRaw = Buffer.alloc(850 * 1024, 0x62);
  await slotWriteFiles(ctx, '/remote/support/.incoming/abc', [
    { path: 'nested/dir/huge.bin', content: bigRaw.toString('base64'), mode: 0o755 },
  ]);
  assert.equal(
    frames.some((f) => f.method === 'fs.writeFiles'),
    false,
    'single >1 MiB file must not use unchunked fs.writeFiles',
  );
  assert.equal(frames[0]?.method, 'fs.mkdir');
  const writeChunks = frames.filter((f) => f.method === 'fs.writeChunk');
  assert.ok(writeChunks.length >= 2, '850 KiB file must stream in multiple <=512 KiB chunks');
  assert.equal(writeChunks[0]?.params.mode, 0o755);
  const reassembled = Buffer.concat(
    writeChunks.map((f) => Buffer.from(String(f.params.content), 'base64')),
  );
  assert.ok(reassembled.equals(bigRaw), 'chunked chunks reassemble to exact original bytes');

  // Case 3: escaping path is rejected before any fallback chunk write
  await assert.rejects(
    slotWriteFiles(ctx, '/remote/support/.incoming/abc', [
      { path: '../escape.bin', content: bigRaw.toString('base64') },
    ]),
    /escapes baseDir/,
  );
});

test('slotWriteFile delegates oversized UTF-8 payloads to chunked fs.writeChunk under 1 MiB per frame', async () => {
  const frames: Array<{ method: string; params: Record<string, unknown>; bytes: number }> = [];
  const ctx = {
    host: 'remote.invalid',
    machine: 'ws-write-file-cap',
    sshTarget: '',
    nodeRequest: async (method: string, input: unknown) => {
      const params = input as Record<string, unknown>;
      const wire = JSON.stringify({ type: 'req', id: 'gw-9999-1700000000000', method, params });
      const bytes = Buffer.byteLength(wire);
      assert.ok(
        bytes <= NODE_LINK_LIMITS.frameBytes,
        `${method} wire frame (${bytes} B) exceeded NODE_LINK_LIMITS.frameBytes (${NODE_LINK_LIMITS.frameBytes} B)`,
      );
      frames.push({ method, params, bytes });
      if (method === 'fs.writeChunk') {
        const content = String(params.content ?? '');
        return { ok: true, bytesWritten: Buffer.from(content, 'base64').byteLength };
      }
      return { ok: true };
    },
  };
  const largeText = 'x'.repeat(NODE_LINK_LIMITS.frameBytes + 64 * 1024);
  await slotWriteFile(ctx, '/remote/task/large.md', largeText);
  assert.equal(
    frames.some((f) => f.method === 'fs.write'),
    false,
    'oversized slotWriteFile must not send a >1 MiB fs.write frame',
  );
  const chunks = frames.filter((f) => f.method === 'fs.writeChunk');
  assert.ok(chunks.length >= 3);
  const reassembled = Buffer.concat(
    chunks.map((f) => Buffer.from(String(f.params.content), 'base64')),
  ).toString('utf8');
  assert.equal(reassembled, largeText);
});
