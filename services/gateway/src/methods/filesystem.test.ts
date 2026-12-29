// @farmslot:serial — writes slot fixtures into the shared repo `pool/` directory.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';

import { WebSocket } from 'ws';

import { DEFAULT_TASK_DIR } from '@farmslot/protocol';

import '../core/private-pool.test-support.js';

import { retainFixtureTask } from '../../../../packages/run-bundle/src/retained.test-support.js';
import { getOrchestratorTaskRoot, poolDirectory, projectsDirectory } from '../core/config.js';
import { statusFile } from '../core/state.js';
import { registerNode, unregisterByWs } from '../fleet/machine-registry.js';
import { handleNodeResponse } from '../fleet/node-rpc.js';
import { runBundleStore } from '../run-completion/retained-artifacts.js';
import { createRun, deleteRun, getRun, updateRun } from '../runs/store.js';
import { createGatewayAuthRuntime, initializeGatewayIdentity } from '../security/auth.js';
import { createRunArtifactMediaGrants } from '../security/run-artifact-media.js';

import {
  fsDelete,
  fsList,
  fsRead,
  fsWrite,
  serveFile,
  serveRunArtifact,
  serveRunArtifactRequest,
} from './filesystem.js';

class FakeNodeWebSocket {
  readyState = WebSocket.OPEN;
  listCalls = 0;
  readTextCalls = 0;
  statCalls = 0;
  readCalls = 0;
  realpathCalls = 0;

  constructor(
    private readonly handlers: {
      onList?: (params: { path: string; root?: string; relPath?: string }) => {
        entries: Array<{ name: string; type: string; size?: number }>;
      };
      onReadText?: (params: { path: string; root?: string; relPath?: string }) => {
        content: string;
      };
      onStat?: (params: { path: string; root?: string; relPath?: string }) => { size: number };
      onRead?: (params: { path: string; root?: string; relPath?: string; maxBytes?: number }) => {
        content: string;
      };
      onRealpath?: (params: { path: string; root?: string; relPath?: string }) => { path: string };
    },
  ) {}

  send(raw: string) {
    const frame = JSON.parse(raw) as {
      id: string;
      method: string;
      params: { path?: string; root?: string; relPath?: string; maxBytes?: number };
    };
    const handlerParams = {
      ...frame.params,
      path:
        frame.params.path ?? path.resolve(frame.params.root ?? '/', frame.params.relPath ?? '.'),
    };
    queueMicrotask(() => {
      if (frame.method === 'fs.list') {
        this.listCalls += 1;
        handleNodeResponse(
          frame.id,
          true,
          this.handlers.onList?.(handlerParams) ?? { entries: [] },
        );
        return;
      }
      if (frame.method === 'fs.read') {
        this.readTextCalls += 1;
        if (!this.handlers.onReadText) {
          handleNodeResponse(frame.id, false, null, `ENOENT: ${handlerParams.path}`);
          return;
        }
        handleNodeResponse(frame.id, true, this.handlers.onReadText(handlerParams));
        return;
      }
      if (frame.method === 'fs.stat') {
        this.statCalls += 1;
        handleNodeResponse(frame.id, true, this.handlers.onStat?.(handlerParams) ?? { size: 0 });
        return;
      }
      if (frame.method === 'fs.readBase64') {
        this.readCalls += 1;
        try {
          handleNodeResponse(
            frame.id,
            true,
            this.handlers.onRead?.(handlerParams) ?? {
              content: Buffer.from('ok').toString('base64'),
            },
          );
        } catch (error) {
          const nodeError = error as NodeJS.ErrnoException;
          handleNodeResponse(frame.id, false, null, nodeError.message, nodeError.code);
        }
        return;
      }
      if (frame.method === 'fs.realpath') {
        this.realpathCalls += 1;
        handleNodeResponse(
          frame.id,
          true,
          this.handlers.onRealpath?.(handlerParams) ?? handlerParams,
        );
        return;
      }
      handleNodeResponse(frame.id, false, null, `unexpected method ${frame.method}`);
    });
  }
}

class MockResponse extends PassThrough {
  statusCode = 200;
  headers: Record<string, string | number | string[]> = {};
  body = '';

  constructor() {
    super();
    this.on('data', (chunk) => {
      this.body += chunk.toString();
    });
  }

  writeHead(statusCode: number, headers: Record<string, string | number | string[]>) {
    this.statusCode = statusCode;
    this.headers = { ...this.headers, ...headers };
    return this;
  }

  appendHeader(name: string, value: string) {
    this.headers[name] = this.headers[name] ? `${this.headers[name]}, ${value}` : value;
    return this;
  }

  setHeader(name: string, value: string | number | string[]) {
    this.headers[name] = value;
    return this;
  }
}

async function withLocalSlot(
  t: TestContext,
  fn: (args: { slotId: string; repoDir: string }) => Promise<void>,
) {
  const repoDir = await mkdtemp(path.join(tmpdir(), 'farmslot-local-filesystem-'));
  await mkdir(poolDirectory(), { recursive: true });
  const slotId = `local-slot-${path.basename(repoDir)}`;
  const poolFile = path.join(poolDirectory(), `${slotId}.json`);
  await writeFile(
    poolFile,
    JSON.stringify({
      machine: 'local-test-machine',
      project: 'demo-project',
      platform: 'ios',
      os: process.platform === 'darwin' ? 'darwin' : 'linux',
      host: 'localhost',
      ssh_user: 'tester',
      slots: [
        {
          id: slotId,
          repo: repoDir,
          session: 'slot',
        },
      ],
    }),
    'utf-8',
  );

  t.after(async () => {
    await rm(repoDir, { recursive: true, force: true });
    await rm(poolFile, { force: true });
  });

  await fn({ slotId, repoDir });
}

async function withRemoteRun(
  t: TestContext,
  fn: (args: {
    runId: string;
    liveRecipeRunId: string;
    liveGroupId: string;
    taskDir: string;
    liveRunDir: string;
    remoteArtifactRoot: string;
    remoteLatestValidPointerPath: string;
    poolFile: string;
  }) => Promise<void>,
) {
  const root = await mkdtemp(path.join(tmpdir(), 'farmslot-filesystem-'));
  const taskDir = path.join(root, 'tasks', 'remote-artifacts');
  const artifactsDir = path.join(taskDir, 'artifacts');
  const liveRunDir = path.join(artifactsDir, 'recipe-runs', 'live-run');
  const remoteArtifactRoot = '/tmp/repo/.task/remote-artifacts/artifacts/recipe-runs/live-run';
  const remoteLatestValidPointerPath =
    '/tmp/repo/.task/remote-artifacts/artifacts/latest-valid-recipe-run.json';
  await mkdir(liveRunDir, { recursive: true });
  await writeFile(path.join(taskDir, 'TASK.md'), '# task\n', 'utf-8');
  await writeFile(
    path.join(liveRunDir, 'summary.json'),
    JSON.stringify({ recipeRunId: 'live-run', status: 'pass' }),
    'utf-8',
  );
  await writeFile(
    path.join(artifactsDir, 'latest-valid-recipe-run.json'),
    JSON.stringify({
      version: 1,
      runId: 'live-run',
      relativeArtifactRoot: 'recipe-runs/live-run',
      updatedAt: '2026-05-28T00:00:00.000Z',
    }),
    'utf-8',
  );
  const run = createRun({
    flowType: 'dev',
    project: 'demo-project',
    ticketOrPr: 'PROJ-1',
    mode: 'interactive',
    slotId: 'remote-slot',
    taskFile: path.join(taskDir, 'TASK.md'),
  });
  updateRun(run.id, {
    status: 'done',
    liveRecipeContext: {
      source: 'recipe-run-artifacts',
      recipeRunId: 'live-run',
      artifactRoot: liveRunDir,
      artifactManifest: [{ path: 'artifacts/summary.json', purpose: 'other' }],
      recipeJson: null,
      recipeQualityArtifact: null,
      qualityReport: null,
      workerLearnings: null,
      isStale: false,
      selectionReason: 'user-selected',
    },
  });

  await mkdir(poolDirectory(), { recursive: true });
  const poolFile = path.join(poolDirectory(), `remote-slot-test-${run.id}.json`);
  await writeFile(
    poolFile,
    JSON.stringify({
      machine: 'remote-machine',
      project: 'demo-project',
      platform: 'ios',
      os: 'linux',
      host: '203.0.113.10',
      ssh_user: 'tester',
      slots: [
        {
          id: 'remote-slot',
          repo: '/tmp/repo',
          session: 'slot',
        },
      ],
    }),
    'utf-8',
  );

  t.after(async () => {
    updateRun(run.id, { status: 'done' });
    await deleteRun(run.id);
    await rm(root, { recursive: true, force: true });
    await rm(poolFile, { force: true });
  });

  await fn({
    runId: run.id,
    liveRecipeRunId: 'live-run',
    liveGroupId: 'live-run',
    taskDir,
    liveRunDir,
    remoteArtifactRoot,
    remoteLatestValidPointerPath,
    poolFile,
  });
}

async function serveRetainedFixture(
  req: Parameters<typeof serveRunArtifact>[0],
  res: Parameters<typeof serveRunArtifact>[1],
) {
  const run = getRun(new URL(req.url!, 'http://localhost').searchParams.get('runId')!)!;
  await retainFixtureTask(path.dirname(run.taskFile!), run, await runBundleStore(true));
  return serveRunArtifact(req, res);
}

test('serveRunArtifact rejects traversal before resolving recipe-run groups', async (t) => {
  await withRemoteRun(t, async ({ runId, liveRecipeRunId }) => {
    const req = {
      url: `/api/run-artifact?runId=${encodeURIComponent(runId)}&recipeRunId=${encodeURIComponent(liveRecipeRunId)}&path=${encodeURIComponent('artifacts/../../secret.txt')}`,
      headers: { host: 'localhost' },
    } as any;
    const res = new MockResponse();
    await serveRetainedFixture(req, res as any);
    assert.equal(res.statusCode, 403);
    assert.match(res.body, /Path traversal not allowed/);
  });
});

test('serveRunArtifact serves recipe-run artifacts from its retained bundle when the slot is remote', async (t) => {
  await withRemoteRun(t, async ({ runId, liveGroupId, liveRunDir }) => {
    const videoPath = path.join(liveRunDir, 'video.mp4');
    await writeFile(videoPath, 'cached-video', 'utf-8');

    const fakeWs = new FakeNodeWebSocket({
      onStat: () => ({ size: 30 * 1024 * 1024 }),
      onRead: () => ({ content: Buffer.from('remote-video').toString('base64') }),
    });
    registerNode('remote-machine', 123, fakeWs as any);
    t.after(() => {
      unregisterByWs(fakeWs as any);
    });

    const req = {
      url: `/api/run-artifact?runId=${encodeURIComponent(runId)}&recipeRunId=${encodeURIComponent(liveGroupId)}&path=${encodeURIComponent('artifacts/video.mp4')}`,
      headers: { host: 'localhost' },
    } as any;
    const res = new MockResponse();
    await serveRetainedFixture(req, res as any);
    await new Promise((resolve) => res.on('finish', resolve));
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.headers['Accept-Ranges'], 'bytes');
    assert.equal(res.body, 'cached-video');
    assert.equal(fakeWs.statCalls, 0);
    assert.equal(fakeWs.readCalls, 0);
  });
});

test('serveRunArtifact supports byte ranges for retained recipe-run videos', async (t) => {
  await withRemoteRun(t, async ({ runId, liveGroupId, liveRunDir }) => {
    const videoPath = path.join(liveRunDir, 'video.mp4');
    await writeFile(videoPath, 'cached-video', 'utf-8');

    const fakeWs = new FakeNodeWebSocket({
      onStat: () => ({ size: 30 * 1024 * 1024 }),
      onRead: () => ({ content: Buffer.from('remote-video').toString('base64') }),
    });
    registerNode('remote-machine', 123, fakeWs as any);
    t.after(() => {
      unregisterByWs(fakeWs as any);
    });

    const req = {
      url: `/api/run-artifact?runId=${encodeURIComponent(runId)}&recipeRunId=${encodeURIComponent(liveGroupId)}&path=${encodeURIComponent('artifacts/video.mp4')}`,
      headers: { host: 'localhost', range: 'bytes=0-5' },
    } as any;
    const res = new MockResponse();
    await serveRetainedFixture(req, res as any);
    await new Promise((resolve) => res.on('finish', resolve));
    assert.equal(res.statusCode, 206, res.body);
    assert.equal(res.headers['Content-Range'], 'bytes 0-5/12');
    assert.equal(res.headers['Content-Length'], 6);
    assert.equal(res.headers['Accept-Ranges'], 'bytes');
    assert.equal(res.body, 'cached');
    assert.equal(fakeWs.statCalls, 0);
    assert.equal(fakeWs.readCalls, 0);
  });
});

test('retained video grants require header authorization and constrain reads to one recording', async (t) => {
  await withRemoteRun(t, async ({ runId, liveGroupId, liveRunDir, taskDir }) => {
    const relativePath = 'artifacts/video.mp4';
    await writeFile(path.join(liveRunDir, 'video.mp4'), 'cached-video');
    await writeFile(path.join(liveRunDir, 'other.mov'), 'other-video');
    await retainFixtureTask(taskDir, getRun(runId)!, await runBundleStore(true));

    const runtime = createGatewayAuthRuntime({
      FARMSLOT_HOME: path.join(taskDir, 'auth'),
      GATEWAY_HOST: '127.0.0.1',
    });
    initializeGatewayIdentity(runtime, { host: '127.0.0.1' });
    const admin = runtime.writer.createPrincipal(
      { type: 'service', displayName: 'Video proof admin' },
      [{ role: 'admin', scope: { kind: 'global' } }],
    );
    const token = runtime.writer.issueCredential(admin.id, 'video proof').secret;
    const unprivileged = runtime.writer.createPrincipal(
      {
        type: 'service',
        displayName: 'Video proof unprivileged service',
      },
      [],
    );
    const unprivilegedToken = runtime.writer.issueCredential(unprivileged.id, 'video proof').secret;
    let now = Date.now();
    const grants = createRunArtifactMediaGrants(() => now);
    const server = createServer(
      (req, res) => void serveRunArtifactRequest(req, res, runtime, grants),
    );
    t.after(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const selectors = new URLSearchParams({ runId, recipeRunId: liveGroupId, path: relativePath });
    const source = new URL(`http://127.0.0.1:${address.port}/api/run-artifact?${selectors}`);
    const rejectRequest = async (url: URL, status: number, options?: RequestInit) => {
      const response = await fetch(url, options);
      await response.text();
      assert.equal(response.status, status);
    };

    await rejectRequest(source, 401);
    await rejectRequest(source, 401, { method: 'POST' });
    const withQueryToken = new URL(source);
    withQueryToken.searchParams.set('token', token);
    await rejectRequest(withQueryToken, 401, { method: 'POST' });
    await rejectRequest(source, 403, {
      method: 'POST',
      headers: { Authorization: `Bearer ${unprivilegedToken}` },
    });
    const authorizedHeaders = { Authorization: `Bearer ${token}` };
    const original = await fetch(source, { headers: authorizedHeaders });
    assert.equal(original.status, 200);
    assert.equal(await original.text(), 'cached-video');

    const issued = await fetch(withQueryToken, { method: 'POST', headers: authorizedHeaders });
    assert.equal(issued.status, 201);
    assert.equal(issued.headers.get('cache-control'), 'private, no-store');
    const { url } = (await issued.json()) as { url: string };
    assert.ok(!url.includes(token));
    const playback = new URL(url, source);
    assert.equal(playback.searchParams.get('path'), 'artifacts/recipe-runs/live-run/video.mp4');
    assert.equal(playback.searchParams.get('recipeRunId'), 'current-artifacts');
    assert.equal(
      playback.searchParams.get('bundleDigest'),
      getRun(runId)?.artifactBundle?.bundleDigest,
    );

    const range = await fetch(playback, { headers: { Range: 'bytes=7-' } });
    assert.equal(range.status, 206);
    assert.equal(range.headers.get('content-range'), 'bytes 7-11/12');
    assert.equal(range.headers.get('cache-control'), 'private, no-store');
    assert.equal(await range.text(), 'video');
    const changedPath = new URL(playback);
    changedPath.searchParams.set('path', 'artifacts/other.mov');
    await rejectRequest(changedPath, 401);
    const otherSource = new URL(source);
    otherSource.searchParams.set('path', 'artifacts/other.mov');
    const otherGrant = await fetch(otherSource, { method: 'POST', headers: authorizedHeaders });
    assert.equal(otherGrant.status, 201);
    const otherVideo = (await otherGrant.json()) as { url: string };
    const otherRange = await fetch(new URL(otherVideo.url, source), {
      headers: { Range: 'bytes=0-4' },
    });
    assert.equal(otherRange.status, 206);
    assert.equal(otherRange.headers.get('content-type'), 'video/quicktime');
    assert.equal(await otherRange.text(), 'other');
    const changedGroup = new URL(playback);
    changedGroup.searchParams.set('recipeRunId', liveGroupId);
    await rejectRequest(changedGroup, 401, { headers: authorizedHeaders });
    const changedByteIdentity = new URL(playback);
    const [expires, , mac] = changedByteIdentity.searchParams.get('mediaGrant')!.split('.');
    changedByteIdentity.searchParams.set('mediaGrant', `${expires}.${'0'.repeat(64)}.${mac}`);
    await rejectRequest(changedByteIdentity, 401);
    await rejectRequest(playback, 401, { method: 'POST' });
    now = Number(expires);
    await rejectRequest(playback, 401);
  });
});

test('serveRunArtifact rejects unsatisfiable byte ranges for retained recipe-run videos', async (t) => {
  await withRemoteRun(t, async ({ runId, liveGroupId, liveRunDir }) => {
    const videoPath = path.join(liveRunDir, 'video.mp4');
    await writeFile(videoPath, 'cached-video', 'utf-8');

    const req = {
      url: `/api/run-artifact?runId=${encodeURIComponent(runId)}&recipeRunId=${encodeURIComponent(liveGroupId)}&path=${encodeURIComponent('artifacts/video.mp4')}`,
      headers: { host: 'localhost', range: 'bytes=99-100' },
    } as any;
    const res = new MockResponse();
    await serveRetainedFixture(req, res as any);
    assert.equal(res.statusCode, 416);
    assert.equal(res.headers['Content-Range'], 'bytes */12');
    assert.equal(res.headers['Accept-Ranges'], 'bytes');
    assert.match(res.body, /Requested Range Not Satisfiable/);
  });
});

test('serveRunArtifact falls back to the latest recipe package when recipeRunId is omitted', async (t) => {
  await withRemoteRun(t, async ({ runId, liveRunDir }) => {
    const videoPath = path.join(liveRunDir, 'video.mp4');
    await writeFile(videoPath, 'cached-video', 'utf-8');

    const req = {
      url: `/api/run-artifact?runId=${encodeURIComponent(runId)}&path=${encodeURIComponent('artifacts/video.mp4')}&vsize=12`,
      headers: { host: 'localhost', range: 'bytes=7-' },
    } as any;
    const res = new MockResponse();
    await serveRetainedFixture(req, res as any);
    await new Promise((resolve) => res.on('finish', resolve));
    assert.equal(res.statusCode, 206, res.body);
    assert.equal(res.headers['Content-Range'], 'bytes 7-11/12');
    assert.equal(res.headers['Accept-Ranges'], 'bytes');
    assert.equal(res.body, 'video');
  });
});

test('serveRunArtifact prefers a recipe package for undeclared stale root media', async (t) => {
  await withRemoteRun(t, async ({ runId, liveRunDir, taskDir }) => {
    const videoPath = path.join(liveRunDir, 'video.mp4');
    await writeFile(videoPath, 'cached-video', 'utf-8');
    await writeFile(path.join(taskDir, 'artifacts', 'video.mp4'), 'stale', 'utf-8');

    const req = {
      url: `/api/run-artifact?runId=${encodeURIComponent(runId)}&path=${encodeURIComponent('artifacts/video.mp4')}&vsize=12`,
      headers: { host: 'localhost' },
    } as any;
    const res = new MockResponse();
    await serveRetainedFixture(req, res as any);
    await new Promise((resolve) => res.on('finish', resolve));
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.headers['Content-Length'], 12);
    assert.equal(res.headers['Accept-Ranges'], 'bytes');
    assert.equal(res.body, 'cached-video');
  });
});

test('a pinned current-artifacts link serves root media beside a promoted recording', async (t) => {
  await withRemoteRun(t, async ({ runId, liveRunDir, taskDir }) => {
    const artifact = 'artifacts/video.mp4';
    const rootMedia = 'exact root recording';
    await writeFile(path.join(taskDir, artifact), rootMedia);
    await writeFile(path.join(liveRunDir, 'video.mp4'), 'promoted recording');
    const digest = createHash('sha256').update(rootMedia).digest('hex');
    const selectors = new URLSearchParams({
      runId,
      path: artifact,
      recipeRunId: 'current-artifacts',
      v: digest,
    });
    const req = { url: '/api/run-artifact?' + selectors, headers: { host: 'localhost' } } as any;
    const res = new MockResponse();
    await serveRetainedFixture(req, res as any);
    await new Promise((resolve) => res.on('finish', resolve));
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.body, rootMedia);
    assert.equal(res.headers.ETag, JSON.stringify(digest));

    const held = { ...req.headers, 'if-none-match': JSON.stringify(digest) };
    const again = new MockResponse();
    await serveRunArtifact({ ...req, headers: held }, again as any);
    assert.deepEqual([again.statusCode, again.body], [304, '']);
  });
});

test('a legacy saved gate can play task media from the retained run bundle', async (t) => {
  await withRemoteRun(t, async ({ runId, liveRunDir, taskDir }) => {
    const artifactPath = 'artifacts/video.mp4';
    const bytes = 'legacy gate recording';
    await writeFile(path.join(taskDir, artifactPath), bytes);
    await writeFile(path.join(liveRunDir, 'video.mp4'), 'unrelated recipe recording');
    const gateId = 'legacy-gate';
    updateRun(runId, {
      decisions: [
        {
          id: gateId,
          type: 'engine_human_gate',
          title: 'Review',
          description: '',
          actions: [],
          createdAt: '2026-11-20T00:00:00Z',
          resolvedAt: '2026-11-20T00:01:00Z',
          payload: {
            kind: 'ready',
            repo: null,
            prNumber: null,
            branch: 'fixture',
            workerReport: '',
            diffStat: { files: 0, additions: 0, deletions: 0 },
          },
        },
      ],
    });
    const selectors = new URLSearchParams({
      runId,
      path: artifactPath,
      recipeRunId: 'current-artifacts',
      v: createHash('sha256').update(bytes).digest('hex'),
    });
    await retainFixtureTask(taskDir, getRun(runId)!, await runBundleStore(true));
    const server = createServer((req, res) => void serveRunArtifact(req, res));
    t.after(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const url = new URL(`http://127.0.0.1:${address.port}/api/run-artifact`);
    url.search = selectors.toString();
    const response = await fetch(url);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(await response.text(), bytes);

    url.searchParams.set('decisionId', gateId);
    const wrong = await fetch(url);
    assert.equal(wrong.status, 404);
    await wrong.text();
  });
});

test('serveRunArtifact keeps declared task files distinct from selected recipe files', async (t) => {
  await withRemoteRun(t, async ({ runId, taskDir, liveRunDir, liveGroupId }) => {
    const files = [
      {
        name: 'report.md',
        task: '# Task report\n',
        recipe: '# Recipe report\n',
        purpose: 'report',
      },
      { name: 'video.mp4', task: 'declared root video', recipe: 'recipe video', purpose: 'video' },
    ] as const;
    for (const file of files) {
      await writeFile(path.join(taskDir, 'artifacts', file.name), file.task);
      await writeFile(path.join(liveRunDir, file.name), file.recipe);
    }
    await writeFile(path.join(taskDir, 'artifacts/pr-description.md'), '# Publication copy\n');
    const artifactManifest = files.map((file) => ({
      path: `artifacts/${file.name}`,
      purpose: file.purpose,
      sha256: createHash('sha256').update(file.task).digest('hex'),
    }));
    updateRun(runId, {
      output: {
        capturedAt: new Date().toISOString(),
        workerFinished: true,
        artifactManifest,
        manifestDigest: createHash('sha256').update(JSON.stringify(artifactManifest)).digest('hex'),
        reportPath: 'artifacts/pr-description.md',
      },
    });
    const server = createServer(async (req, res) => {
      await serveRetainedFixture(req, res);
    });
    t.after(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    for (const file of files) {
      const url = new URL(`http://127.0.0.1:${address.port}/api/run-artifact`);
      url.searchParams.set('runId', runId);
      url.searchParams.set('path', `artifacts/${file.name}`);
      const sha256 = createHash('sha256').update(file.task).digest('hex');
      for (const version of [sha256, null]) {
        if (version) url.searchParams.set('v', version);
        else url.searchParams.delete('v');
        const response = await fetch(url);
        assert.equal(response.status, 200, await response.clone().text());
        assert.equal(await response.text(), file.task);
      }
      url.searchParams.set('recipeRunId', liveGroupId);
      const recipeResponse = await fetch(url);
      assert.equal(recipeResponse.status, 200);
      assert.equal(await recipeResponse.text(), file.recipe);
    }
  });
});

test('serveRunArtifact reports missing retained media without consulting the remote slot', async (t) => {
  await withRemoteRun(t, async ({ runId, liveGroupId }) => {
    const fakeWs = new FakeNodeWebSocket({
      onRead: () => {
        throw new Error('No slot reads');
      },
    });
    registerNode('remote-machine', 123, fakeWs as any);
    t.after(() => unregisterByWs(fakeWs as any));
    const req = {
      url: `/api/run-artifact?runId=${runId}&recipeRunId=${liveGroupId}&path=artifacts/video.mp4`,
      headers: { host: 'localhost' },
    } as any;
    const res = new MockResponse();
    await serveRetainedFixture(req, res as any);
    assert.equal(res.statusCode, 404);
    assert.match(res.body, /Artifact was not retained/);
    assert.equal(fakeWs.statCalls, 0);
    assert.equal(fakeWs.readCalls, 0);
  });
});

test('a new retained capture exposes its own recipe-run group', async (t) => {
  await withRemoteRun(t, async ({ runId, liveGroupId, liveRunDir }) => {
    await writeFile(
      path.join(liveRunDir, 'summary.json'),
      JSON.stringify({ recipeRunId: 'live-run', status: 'fail' }),
      'utf-8',
    );
    const initialReq = {
      url: `/api/run-artifact?runId=${encodeURIComponent(runId)}&recipeRunId=${encodeURIComponent(liveGroupId)}&path=${encodeURIComponent('artifacts/summary.json')}`,
      headers: { host: 'localhost' },
    } as any;
    const initialRes = new MockResponse();
    await serveRetainedFixture(initialReq, initialRes as any);
    await new Promise((resolve) => initialRes.on('finish', resolve));
    assert.equal(initialRes.statusCode, 200, initialRes.body);

    const nextRunDir = path.join(path.dirname(liveRunDir), 'next-run');
    await mkdir(nextRunDir, { recursive: true });
    await writeFile(
      path.join(nextRunDir, 'summary.json'),
      JSON.stringify({ recipeRunId: 'next-run', status: 'pass' }),
      'utf-8',
    );
    updateRun(runId, {
      liveRecipeContext: {
        source: 'recipe-run-live',
        recipeRunId: 'next-run',
        artifactRoot: nextRunDir,
        artifactManifest: [{ path: 'artifacts/summary.json', purpose: 'other' }],
        recipeJson: null,
        recipeQualityArtifact: null,
        qualityReport: null,
        workerLearnings: null,
        isStale: false,
        selectionReason: 'user-selected',
      },
    });

    const nextReq = {
      url: `/api/run-artifact?runId=${encodeURIComponent(runId)}&recipeRunId=${encodeURIComponent('next-run')}&path=${encodeURIComponent('artifacts/summary.json')}`,
      headers: { host: 'localhost' },
    } as any;
    const nextRes = new MockResponse();
    await serveRetainedFixture(nextReq, nextRes as any);
    await new Promise((resolve) => nextRes.on('finish', resolve));
    assert.equal(nextRes.statusCode, 200);
    assert.match(nextRes.body, /pass/);
  });
});

test('serveRunArtifact rejects symlink escapes from local recipe-run caches', async (t) => {
  await withRemoteRun(t, async ({ runId, liveGroupId, liveRunDir, taskDir }) => {
    const outsidePath = path.join(taskDir, 'secret.txt');
    await writeFile(outsidePath, 'outside', 'utf-8');
    await symlink(outsidePath, path.join(liveRunDir, 'escape.txt'));

    const req = {
      url: `/api/run-artifact?runId=${encodeURIComponent(runId)}&recipeRunId=${encodeURIComponent(liveGroupId)}&path=${encodeURIComponent('artifacts/escape.txt')}`,
      headers: { host: 'localhost' },
    } as any;
    const res = new MockResponse();
    await assert.rejects(serveRetainedFixture(req, res as any), /Artifact is redirected/);
  });
});

test('serveRunArtifact rejects symlinked recipe-run roots before serving local caches', async (t) => {
  await withRemoteRun(t, async ({ runId, liveGroupId, liveRunDir, taskDir }) => {
    const outsideDir = path.join(taskDir, 'outside-run');
    await mkdir(outsideDir, { recursive: true });
    await writeFile(
      path.join(outsideDir, 'summary.json'),
      JSON.stringify({ recipeRunId: 'next-run', status: 'pass' }),
      'utf-8',
    );
    await writeFile(path.join(outsideDir, 'video.mp4'), 'outside-video', 'utf-8');
    await rm(liveRunDir, { recursive: true, force: true });
    await symlink(outsideDir, liveRunDir);

    const req = {
      url: `/api/run-artifact?runId=${encodeURIComponent(runId)}&recipeRunId=${encodeURIComponent(liveGroupId)}&path=${encodeURIComponent('artifacts/video.mp4')}`,
      headers: { host: 'localhost' },
    } as any;
    const res = new MockResponse();
    await assert.rejects(serveRetainedFixture(req, res as any), /Artifact is redirected/);
  });
});

test('fsList classifies local symlinked directories as directories', async (t) => {
  await withLocalSlot(t, async ({ slotId, repoDir }) => {
    const linkedDir = path.join(repoDir, 'temp', 'recipe', 'runtime', '.observability');
    await mkdir(linkedDir, { recursive: true });
    await writeFile(path.join(linkedDir, 'statusline.json'), '{}', 'utf-8');
    await symlink(linkedDir, path.join(repoDir, '.observability'));

    const result = await fsList({ slotId, path: '.', includeIgnored: true });

    assert.deepEqual(
      result.entries.find((entry) => entry.name === '.observability'),
      { name: '.observability', type: 'directory', path: '.observability' },
    );
  });
});

test('fsList survives Git exiting before it consumes a large stdin request', async (t) => {
  await withLocalSlot(t, async ({ slotId, repoDir }) => {
    const names = Array.from({ length: 2048 }, (_, i) => `entry-${i}-${'x'.repeat(200)}`);
    // This is a non-Git directory. Git exits before reading the queued request.
    for (let i = 0; i < names.length; i += 64) {
      await Promise.all(names.slice(i, i + 64).map((name) => mkdir(path.join(repoDir, name))));
    }
    const result = await fsList({ slotId, path: '.', includeIgnored: true });
    assert.equal(result.entries.length, names.length);
    assert.ok(result.entries.every((entry) => entry.type === 'directory' && !entry.ignored));
  });
});

test('fsList keeps Git ignore annotations and no-match results', async (t) => {
  await withLocalSlot(t, async ({ slotId, repoDir }) => {
    execFileSync('git', ['init', '-q', '-b', 'main', repoDir]);
    await mkdir(path.join(repoDir, 'ignored', 'sub'), { recursive: true });
    await writeFile(path.join(repoDir, 'ignored', 'nested.txt'), 'secret');
    await writeFile(path.join(repoDir, 'ignored', 'sub', 'deep.txt'), 'deep');
    await mkdir(path.join(repoDir, 'visible'));
    await writeFile(path.join(repoDir, 'café.log'), 'unicode');
    await writeFile(path.join(repoDir, '.gitignore'), 'ignored/\n*.log\n');
    const filtered = await fsList({ slotId, path: '.' });
    assert.equal(
      filtered.entries.some((entry) => entry.name === 'ignored'),
      false,
    );
    assert.equal(
      filtered.entries.some((entry) => entry.name === 'café.log'),
      false,
    );
    const annotated = await fsList({ slotId, path: '.', includeIgnored: true });
    assert.equal(annotated.entries.find((entry) => entry.name === 'ignored')?.ignored, true);
    assert.equal(annotated.entries.find((entry) => entry.name === 'café.log')?.ignored, true);
    assert.equal(annotated.entries.find((entry) => entry.name === 'visible')?.ignored, undefined);

    const nested = await fsList({ slotId, path: 'ignored', includeIgnored: true });
    assert.equal(nested.entries.find((entry) => entry.name === 'nested.txt')?.ignored, true);
    assert.equal(nested.entries.find((entry) => entry.name === 'sub')?.ignored, true);

    const deep = await fsList({ slotId, path: 'ignored/sub', includeIgnored: true });
    assert.equal(deep.entries.find((entry) => entry.name === 'deep.txt')?.ignored, true);

    await writeFile(path.join(repoDir, '.gitignore'), '');
    const unmatched = await fsList({ slotId, path: '.' });
    assert.ok(unmatched.entries.some((entry) => entry.name === 'ignored'));
    assert.ok(unmatched.entries.every((entry) => !entry.ignored));
  });
});

test('fsRead rejects local symlink escapes from slot repos', async (t) => {
  await withLocalSlot(t, async ({ slotId, repoDir }) => {
    const outsideDir = await mkdtemp(path.join(tmpdir(), 'farmslot-outside-'));
    t.after(() => rm(outsideDir, { recursive: true, force: true }));
    await writeFile(path.join(outsideDir, 'secret.txt'), 'outside', 'utf-8');
    await symlink(path.join(outsideDir, 'secret.txt'), path.join(repoDir, 'escape.txt'));

    await assert.rejects(
      () => fsRead({ slotId, path: 'escape.txt' }),
      /Path traversal not allowed/,
    );
  });
});

test('fsWrite rejects local symlink escapes from slot repos', async (t) => {
  await withLocalSlot(t, async ({ slotId, repoDir }) => {
    const outsideDir = await mkdtemp(path.join(tmpdir(), 'farmslot-outside-'));
    t.after(() => rm(outsideDir, { recursive: true, force: true }));
    const outsideFile = path.join(outsideDir, 'secret.txt');
    await writeFile(outsideFile, 'outside', 'utf-8');
    await symlink(outsideFile, path.join(repoDir, 'escape.txt'));

    await assert.rejects(
      () => fsWrite({ slotId, path: 'escape.txt', content: 'changed' }),
      /Path traversal not allowed/,
    );
  });
});

test('fsRead and fsWrite refuse final-component symlinks inside the repo', async (t) => {
  await withLocalSlot(t, async ({ slotId, repoDir }) => {
    const target = path.join(repoDir, 'target.txt');
    await writeFile(target, 'original', 'utf-8');
    await symlink(target, path.join(repoDir, 'link.txt'));

    await assert.rejects(() => fsRead({ slotId, path: 'link.txt' }), /final-component symlink/);
    await assert.rejects(
      () => fsWrite({ slotId, path: 'link.txt', content: 'changed' }),
      /final-component symlink/,
    );
    assert.equal(await readFile(target, 'utf-8'), 'original');
  });
});

test('gateway fs reads and writes refuse ordinary .git paths', async (t) => {
  await withLocalSlot(t, async ({ slotId, repoDir }) => {
    await mkdir(path.join(repoDir, '.git'));
    const configPath = path.join(repoDir, '.git', 'config');
    await writeFile(configPath, 'safe', 'utf-8');

    await assert.rejects(() => fsRead({ slotId, path: '.git/config' }), /Access to \.git/);
    await assert.rejects(
      () => fsWrite({ slotId, path: '.git/config', content: 'corrupt' }),
      /Access to \.git/,
    );
    await assert.rejects(() => fsDelete({ slotId, path: '.git/config' }), /Access to \.git/);
    assert.equal(await readFile(configPath, 'utf-8'), 'safe');
  });
});

test('fsDelete rejects local symlink-directory escapes from slot repos', async (t) => {
  await withLocalSlot(t, async ({ slotId, repoDir }) => {
    const outsideDir = await mkdtemp(path.join(tmpdir(), 'farmslot-outside-'));
    t.after(() => rm(outsideDir, { recursive: true, force: true }));
    await writeFile(path.join(outsideDir, 'secret.txt'), 'outside', 'utf-8');
    await symlink(outsideDir, path.join(repoDir, 'escape-dir'));

    await assert.rejects(
      () => fsDelete({ slotId, path: 'escape-dir/secret.txt' }),
      /Path traversal not allowed/,
    );
  });
});

test('serveFile rejects local symlink escapes from slot repos', async (t) => {
  await withLocalSlot(t, async ({ slotId, repoDir }) => {
    const outsideDir = await mkdtemp(path.join(tmpdir(), 'farmslot-outside-'));
    t.after(() => rm(outsideDir, { recursive: true, force: true }));
    await writeFile(path.join(outsideDir, 'secret.txt'), 'outside', 'utf-8');
    await symlink(path.join(outsideDir, 'secret.txt'), path.join(repoDir, 'escape.txt'));

    const req = {
      url: `/api/file?slotId=${encodeURIComponent(slotId)}&path=${encodeURIComponent('escape.txt')}`,
      headers: { host: 'localhost' },
    } as any;
    const res = new MockResponse();
    await serveFile(req, res as any);

    assert.equal(res.statusCode, 403);
    assert.match(res.body, /Path traversal not allowed/);
  });
});

test('serveFile maps oversized remote reads to HTTP 413', async (t) => {
  await mkdir(poolDirectory(), { recursive: true });
  const slotId = `remote-file-${Date.now()}`;
  const poolFile = path.join(poolDirectory(), `${slotId}.json`);
  await writeFile(
    poolFile,
    JSON.stringify({
      machine: 'remote-file-machine',
      project: 'demo-project',
      platform: 'cli',
      os: 'linux',
      host: '203.0.113.11',
      ssh_user: 'tester',
      slots: [{ id: slotId, repo: '/tmp/repo', session: 'slot' }],
    }),
  );
  const fakeWs = new FakeNodeWebSocket({
    onRead: () => {
      throw new Error('Remote artifact too large to proxy (999999999 bytes)');
    },
  });
  registerNode('remote-file-machine', 123, fakeWs as any);
  t.after(async () => {
    unregisterByWs(fakeWs as any);
    await rm(poolFile, { force: true });
  });

  const req = {
    url: `/api/file?slotId=${encodeURIComponent(slotId)}&path=${encodeURIComponent('large.bin')}`,
    headers: { host: 'localhost' },
  } as any;
  const res = new MockResponse();
  await serveFile(req, res as any);

  assert.equal(res.statusCode, 413);
  assert.match(res.body, /too large to proxy/);
});

test('live operation logs distinguish empty files, missing files and a reused slot', async (t) => {
  await withRemoteRun(t, async ({ runId, taskDir, poolFile }) => {
    const repo = path.dirname(taskDir);
    const liveTask = path.join(repo, DEFAULT_TASK_DIR, 'operation-log');
    const log = 'artifacts/operations/8576ed9d-221c-4f85-89fb-90d5664c9df5.log';
    await mkdir(path.join(liveTask, 'artifacts/operations'), { recursive: true });
    await writeFile(path.join(liveTask, 'TASK.md'), '# task');
    await writeFile(path.join(liveTask, log), '');
    const pool = JSON.parse(await readFile(poolFile, 'utf8'));
    const project = `operation-log-${runId}`;
    const projectDirectory = path.join(projectsDirectory(), project);
    await mkdir(projectDirectory, { recursive: true });
    await writeFile(path.join(projectDirectory, 'project.json'), JSON.stringify({ name: project }));
    t.after(() => rm(projectDirectory, { recursive: true, force: true }));
    pool.host = 'localhost';
    pool.project = project;
    pool.slots[0].repo = repo;
    await writeFile(poolFile, JSON.stringify(pool));
    updateRun(runId, {
      status: 'monitoring',
      project,
      taskFile: path.join(getOrchestratorTaskRoot(project), 'operation-log/TASK.md'),
    });
    const previousStatus = await readFile(statusFile, 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    t.after(async () => {
      if (previousStatus === null) await rm(statusFile, { force: true });
      else await writeFile(statusFile, previousStatus);
    });
    const claim = async (owner: string) => {
      const status = previousStatus ? JSON.parse(previousStatus) : { slots: [] };
      status.slots = [
        ...status.slots.filter((row: { slot: string }) => row.slot !== 'remote-slot'),
        { slot: 'remote-slot', current_run_id: owner, lifecycle: 'busy' },
      ];
      await mkdir(path.dirname(statusFile), { recursive: true });
      await writeFile(statusFile, JSON.stringify(status));
    };
    await claim(runId);
    const server = createServer((req, res) => void serveRunArtifact(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
      server.closeAllConnections();
      return new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const url = `http://127.0.0.1:${address.port}/api/run-artifact?runId=${runId}&path=${encodeURIComponent(log)}`;
    const empty = await fetch(url);
    assert.equal(empty.status, 200, await empty.text());
    assert.equal(empty.headers.get('Content-Length'), '0');
    const suffix = await fetch(url, { headers: { Range: 'bytes=-65536' } });
    assert.equal(suffix.status, 416);
    assert.equal(suffix.headers.get('Content-Range'), 'bytes */0');
    await writeFile(path.join(liveTask, log), 'hello\n');
    const content = await fetch(url, { headers: { Range: 'bytes=-65536' } });
    assert.equal(content.status, 206);
    assert.equal(await content.text(), 'hello\n');
    const pinned = await fetch(url + '&bundleDigest=' + 'a'.repeat(64));
    assert.equal(pinned.status, 404);
    assert.doesNotMatch(await pinned.text(), /hello/);
    await rm(path.join(liveTask, log));
    const missing = await fetch(url);
    assert.equal(missing.status, 404);
    await writeFile(path.join(liveTask, log), 'new owner secret');
    await claim('another-run');
    const reused = await fetch(url);
    assert.equal(reused.status, 404);
    assert.doesNotMatch(await reused.text(), /new owner secret/);
  });
});
