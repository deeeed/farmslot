import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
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

import { authorizeHttpRequest, createGatewayAuthRuntime } from '../security/auth.js';

import {
  handleRunBundleImportHttpRequest,
  isRunBundleImportHttpRoute,
  type RunBundleImportHttpDeps,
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
  run: (baseUrl: string) => Promise<void>,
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
    await run(`http://127.0.0.1:${port}`);
  } finally {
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

test('POST /api/run-bundles/import enforces admin auth, streams archive, and cleans up temp dir', async (t) => {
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
  const { readFileSync } = await import('node:fs');
  const bundleBytes = readFileSync(bundleFile);

  const receivedCalls: Array<{
    params: RunBundleImportParams;
    existsDuringImport: boolean;
    size: number;
  }> = [];
  let shouldFail = false;

  const deps: RunBundleImportHttpDeps = {
    env,
    tempRoot,
    maxBytes: bundleBytes.byteLength + 1024,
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

  await withHttpServer(
    async (req, res) => {
      if (
        await authorizeHttpRequest({
          runtime,
          req,
          res,
          resource: 'run-bundle-import',
          headerOnly: true,
        })
      ) {
        await handleRunBundleImportHttpRequest(req, res, deps);
      }
    },
    async (baseUrl) => {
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

      // Admin -> 200 OK, archive staged and then cleaned up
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

      // Oversized upload (exceeds maxBytes) -> 413 and temp upload dir cleaned up
      shouldFail = false;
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
      assert.deepEqual(readdirSync(tempRoot), [], 'temp upload dir must be removed on 413');
    },
  );
});
