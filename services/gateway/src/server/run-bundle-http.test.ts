import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  request as httpRequest,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  RUN_BUNDLE_IMPORT_HTTP_PATH,
  type RunBundleImportParams,
  type RunBundleImportResult,
} from '@farmslot/protocol';
import { packTask, type PackTaskScrubber } from '@farmslot/run-bundle';

import { HeavyWriteRefusedError } from '../core/heavy-write-room.js';
import { createGatewayAuthRuntime } from '../security/auth.js';

import {
  isRunBundleImportHttpRoute,
  type RunBundleImportHttpDeps,
  serveRunBundleImportHttpRequest,
} from './run-bundle-http.js';

const NOOP_SCRUBBER: PackTaskScrubber = {
  text: (content) => ({ text: content }),
  name: (name) => ({ text: name }),
};

function createFixtureBundle(dir: string): string {
  const taskDir = path.join(dir, 'task');
  mkdirSync(path.join(taskDir, 'inputs'), { recursive: true });
  writeFileSync(path.join(taskDir, 'TASK.md'), '# Task\n\n## Description\n\nHTTP upload.\n');
  writeFileSync(path.join(taskDir, 'CHECKLIST.md'), '- [x] Done\n');
  writeFileSync(
    path.join(taskDir, 'SIGNAL.json'),
    JSON.stringify({ status: 'complete', timestamp: '2026-12-01T12:00:00.000Z' }),
  );
  writeFileSync(
    path.join(taskDir, 'inputs', 'handoff.json'),
    JSON.stringify({
      attemptId: 'attempt-http-upload-1',
      project: 'demo',
      repo: 'owner/demo',
      flow: 'dev',
      startedAt: '2026-12-01T11:00:00.000Z',
      task: { title: 'HTTP upload fixture' },
    }),
  );
  const out = path.join(dir, 'fixture.farmrun');
  packTask({ taskDir, outputPath: out, scrubber: NOOP_SCRUBBER });
  return out;
}

async function withHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  run: (baseUrl: string, port: number) => Promise<void>,
): Promise<void> {
  const server = createServer((req, res) => {
    void handler(req, res).catch((err) => {
      if (!res.headersSent) res.writeHead(500);
      res.end(String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`, port);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('isRunBundleImportHttpRoute matches only /api/run-bundles/import with or without query', () => {
  assert.equal(isRunBundleImportHttpRoute(RUN_BUNDLE_IMPORT_HTTP_PATH), true);
  assert.equal(isRunBundleImportHttpRoute(`${RUN_BUNDLE_IMPORT_HTTP_PATH}?mode=seed`), true);
  assert.equal(isRunBundleImportHttpRoute(`${RUN_BUNDLE_IMPORT_HTTP_PATH}/extra`), false);
  assert.equal(isRunBundleImportHttpRoute('/api/run-artifact?runId=1'), false);
  assert.equal(isRunBundleImportHttpRoute(undefined), false);
});

test('serveRunBundleImportHttpRequest enforces admin auth, disk floor, streaming limits, and cleanup', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'farmslot-run-bundle-http-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = path.join(root, 'home');
  const tempRoot = path.join(root, 'uploads');
  mkdirSync(home, { recursive: true });
  mkdirSync(tempRoot, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FARMSLOT_HOME: home,
    GATEWAY_HOST: '0.0.0.0',
  };
  const runtime = createGatewayAuthRuntime(env);
  const admin = runtime.writer.createPrincipal({ type: 'service', displayName: 'Admin' }, [
    { role: 'admin', scope: { kind: 'global' } },
  ]);
  const adminCred = runtime.writer.issueCredential(admin.id, 'admin-token');

  const operator = runtime.writer.createPrincipal({ type: 'person', displayName: 'Operator' }, [
    { role: 'operator', scope: { kind: 'global' } },
  ]);
  const operatorCred = runtime.writer.issueCredential(operator.id, 'operator-token');
  const operatorGrant = await runtime.writer.exchangePersonCredential(operatorCred.secret, {
    deviceName: 'CLI',
    deviceKind: 'cli',
  });

  const node = runtime.writer.createPrincipal(
    { type: 'node', displayName: 'Node', machine: 'worker-1' },
    [],
  );
  const nodeCred = runtime.writer.issueCredential(node.id, 'node-token');

  const bundleFile = createFixtureBundle(root);
  const bundleBytes = readFileSync(bundleFile);

  const receivedCalls: Array<{
    params: RunBundleImportParams;
    existsDuringImport: boolean;
    size: number;
  }> = [];
  let shouldFail = false;
  let refuseDisk = false;
  const writeRoomChecks: Array<{ dir: string; copyBytes?: number }> = [];

  const deps: RunBundleImportHttpDeps = {
    env,
    tempRoot,
    maxBytes: bundleBytes.byteLength + 1024,
    assertWriteRoom: async (dir, _env, copyBytes) => {
      writeRoomChecks.push({ dir, copyBytes });
      if (refuseDisk) {
        throw new HeavyWriteRefusedError(`Refusing to write ${dir}: under the floor`);
      }
    },
    importHandler: async (params) => {
      const existsDuringImport = existsSync(params.bundlePath);
      const size = existsDuringImport ? readFileSync(params.bundlePath).byteLength : 0;
      receivedCalls.push({ params, existsDuringImport, size });
      if (shouldFail) throw new Error('Simulated import failure');
      return {
        manifest: {
          version: 1,
          profile: 'reference',
          exportedAt: '2026-12-01T12:00:00.000Z',
          bundleId: 'bundle-1',
          source: { farmslotRoot: 'skill-only', runIds: ['r1'] },
          remapPolicy: 'remap-ids',
          runs: [],
          entries: {},
        },
        importedRunIds: ['imported-run-1'],
        idMap: { r1: 'imported-run-1' },
        packagePaths: [],
      } satisfies RunBundleImportResult;
    },
  };

  let onNextServerStart: ((handle: { done: Promise<void> }) => void) | undefined;
  let lastServerDone: Promise<void> = Promise.resolve();
  await withHttpServer(
    async (req, res) => {
      const work = serveRunBundleImportHttpRequest(req, res, runtime, deps);
      lastServerDone = work;
      const notify = onNextServerStart;
      onNextServerStart = undefined;
      notify?.({ done: work });
      await work;
    },
    async (baseUrl, port) => {
      const url = `${baseUrl}${RUN_BUNDLE_IMPORT_HTTP_PATH}?mode=reference-only`;

      // Unauthenticated -> 401
      const unauth = await fetch(url, { method: 'POST', body: bundleBytes });
      assert.equal(unauth.status, 401);

      // Operator (non-admin) -> 403
      const opRes = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${operatorGrant.accessToken}` },
        body: bundleBytes,
      });
      assert.equal(opRes.status, 403);

      // Node credential -> 403
      const nodeRes = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${nodeCred.secret}` },
        body: bundleBytes,
      });
      assert.equal(nodeRes.status, 403);

      // Pre-staging disk floor refusal -> 507 before writing any staged bytes
      refuseDisk = true;
      const diskRes = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminCred.secret}`,
          'Content-Type': 'application/octet-stream',
        },
        body: bundleBytes,
      });
      assert.equal(diskRes.status, 507);
      assert.equal(receivedCalls.length, 0);
      assert.deepEqual(readdirSync(tempRoot), []);
      refuseDisk = false;

      // Admin -> 200 OK, archive staged and then cleaned up before response
      const okRes = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminCred.secret}`,
          'Content-Type': 'application/octet-stream',
        },
        body: bundleBytes,
      });
      assert.equal(okRes.status, 200);
      const body = (await okRes.json()) as RunBundleImportResult;
      assert.deepEqual(body.importedRunIds, ['imported-run-1']);
      assert.equal(receivedCalls.length, 1);
      assert.equal(receivedCalls[0]!.params.mode, 'reference-only');
      assert.equal(receivedCalls[0]!.existsDuringImport, true);
      assert.equal(receivedCalls[0]!.size, bundleBytes.byteLength);
      assert.ok(
        writeRoomChecks.some((c) => c.dir === tempRoot && c.copyBytes === bundleBytes.byteLength),
      );
      assert.deepEqual(readdirSync(tempRoot), [], 'temp upload dir must be removed on success');

      // Import failure -> 400 and temp upload dir cleaned up
      shouldFail = true;
      const failRes = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminCred.secret}`,
          'Content-Type': 'application/octet-stream',
        },
        body: bundleBytes,
      });
      assert.equal(failRes.status, 400);
      const failJson = (await failRes.json()) as { error?: string };
      assert.match(failJson.error ?? '', /Simulated import failure/);
      assert.deepEqual(readdirSync(tempRoot), [], 'temp upload dir must be removed on failure');

      // Declared Content-Length over maxBytes -> 413 without staging
      shouldFail = false;
      const callsBeforeLimit = receivedCalls.length;
      const tooBig = Buffer.alloc((deps.maxBytes ?? 0) + 512, 0x41);
      const bigRes = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminCred.secret}`,
          'Content-Type': 'application/octet-stream',
        },
        body: tooBig,
      });
      assert.equal(bigRes.status, 413);
      assert.equal(receivedCalls.length, callsBeforeLimit);
      assert.deepEqual(readdirSync(tempRoot), []);

      // Chunked streaming upload (no Content-Length) exceeding maxBytes -> 413 and cleans up partial file
      const chunkedStatus = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            hostname: '127.0.0.1',
            port,
            path: `${RUN_BUNDLE_IMPORT_HTTP_PATH}?mode=seed`,
            method: 'POST',
            headers: {
              Authorization: `Bearer ${adminCred.secret}`,
              'Content-Type': 'application/octet-stream',
              'Transfer-Encoding': 'chunked',
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        req.on('error', () => {
          // Server may close the socket after sending 413 while we are still writing chunks.
        });
        req.write(Buffer.alloc(512, 0x42));
        req.write(Buffer.alloc((deps.maxBytes ?? 0) + 512, 0x43));
        req.end();
        setTimeout(() => reject(new Error('chunked upload timed out')), 4_000).unref();
      });
      await lastServerDone;
      assert.equal(chunkedStatus, 413);
      assert.equal(receivedCalls.length, callsBeforeLimit);
      assert.deepEqual(
        readdirSync(tempRoot),
        [],
        'chunked over-limit upload must clean up temp dir',
      );

      // Mid-upload client disconnect after staging partial bytes -> never imports and removes temp dir
      const abortHandlerStarted = new Promise<{ done: Promise<void> }>((resolve) => {
        onNextServerStart = resolve;
      });
      const abortReq = httpRequest({
        hostname: '127.0.0.1',
        port,
        path: `${RUN_BUNDLE_IMPORT_HTTP_PATH}?mode=seed`,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminCred.secret}`,
          'Content-Type': 'application/octet-stream',
          'Transfer-Encoding': 'chunked',
        },
      });
      abortReq.on('error', () => {
        // Expected when we destroy the client socket mid-upload.
      });
      abortReq.write(Buffer.alloc(256, 0x44));
      // Wait until the server actually created its temp dir and staged partial bytes on disk.
      const deadline = Date.now() + 3_000;
      let sawStagedBytes = false;
      while (Date.now() < deadline) {
        const dirs = readdirSync(tempRoot);
        if (dirs.length > 0) {
          const staged = path.join(tempRoot, dirs[0]!, 'upload.farmrun');
          if (existsSync(staged) && readFileSync(staged).byteLength > 0) {
            sawStagedBytes = true;
            break;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(sawStagedBytes, true, 'server must have staged partial bytes before abort');
      const { done: serverDonePromise } = await Promise.race([
        abortHandlerStarted,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('abort request did not reach handler')), 3_000).unref(),
        ),
      ]);
      abortReq.destroy();
      await Promise.race([
        serverDonePromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('abort handler did not settle')), 3_000).unref(),
        ),
      ]);
      assert.equal(receivedCalls.length, callsBeforeLimit);
      assert.deepEqual(readdirSync(tempRoot), [], 'aborted upload must clean up temp dir');
    },
  );
});
