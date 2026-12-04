import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { STANDALONE_HTML_HTTP_CSP } from '@farmslot/protocol';

import { serveCopilotArtifactRequest } from '../copilot-runtime/artifact-http.js';
import { CopilotArtifactsStore } from '../copilot-runtime/artifacts-store.js';
import { CopilotRuntimeController } from '../copilot-runtime/controller.js';
import { CopilotRuntimeStore } from '../copilot-runtime/session-store.js';
import { createGatewayAuthRuntime } from '../security/auth.js';

test('GET /api/copilot-artifact enforces auth, opaque ID lookup, sandbox CSP without allow-same-origin, and nosniff', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'farmslot-copilot-artifact-http-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const allowedDir = path.join(root, 'allowed');
  await mkdir(allowedDir, { recursive: true });

  const htmlFile = path.join(allowedDir, 'report.html');
  await writeFile(
    htmlFile,
    '<!DOCTYPE html><html><head><title>Bench Report</title><base href="https://evil.example/"></head><body><h1>Bench</h1><script>window.__ran = true;</script></body></html>',
    'utf8',
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FARMSLOT_HOME: root,
    GATEWAY_HOST: '0.0.0.0',
  };
  const runtime = createGatewayAuthRuntime(env);
  const admin = runtime.writer.createPrincipal({ type: 'service', displayName: 'Owner Service' }, [
    { role: 'admin', scope: { kind: 'global' } },
  ]);
  const adminCred = runtime.writer.issueCredential(admin.id, 'owner-token');
  const node = runtime.writer.createPrincipal(
    { type: 'node', displayName: 'Worker Node', machine: 'worker-1' },
    [],
  );
  const nodeCred = runtime.writer.issueCredential(node.id, 'node-token');

  const store = new CopilotRuntimeStore(root);
  const artifactsStore = new CopilotArtifactsStore({
    dir: store.dir,
    allowlistedRoots: () => [allowedDir],
    checkoutDir: () => allowedDir,
  });
  const controller = new CopilotRuntimeController({
    store,
    artifactsStore,
    checkout: allowedDir,
    hygieneCheckIntervalMs: 0,
  });
  t.after(() => controller.dispose());

  const { artifact } = await controller.registerArtifact({ filePath: htmlFile });

  const server = createServer((req, res) => {
    void serveCopilotArtifactRequest(req, res, runtime, controller);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  // 1. Unauthenticated request is rejected (401).
  const unauth = await fetch(`${baseUrl}/api/copilot-artifact?id=${artifact.id}`);
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers.get('x-content-type-options'), 'nosniff');

  // 2. Node credential is forbidden (403).
  const nodeRes = await fetch(`${baseUrl}/api/copilot-artifact?id=${artifact.id}`, {
    headers: { Authorization: `Bearer ${nodeCred.secret}` },
  });
  assert.equal(nodeRes.status, 403);

  // 3. POST method is rejected (405).
  const postRes = await fetch(`${baseUrl}/api/copilot-artifact?id=${artifact.id}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminCred.secret}` },
  });
  assert.equal(postRes.status, 405);

  // 4. Raw path query parameter is rejected (400).
  const pathRes = await fetch(
    `${baseUrl}/api/copilot-artifact?path=${encodeURIComponent(htmlFile)}`,
    { headers: { Authorization: `Bearer ${adminCred.secret}` } },
  );
  assert.equal(pathRes.status, 400);

  // 5. Non-UUID / missing id is rejected (400), unknown UUID returns 404.
  const badIdRes = await fetch(`${baseUrl}/api/copilot-artifact?id=../../etc/passwd`, {
    headers: { Authorization: `Bearer ${adminCred.secret}` },
  });
  assert.equal(badIdRes.status, 400);

  const missingRes = await fetch(
    `${baseUrl}/api/copilot-artifact?id=22222222-2222-4222-8222-222222222222`,
    { headers: { Authorization: `Bearer ${adminCred.secret}` } },
  );
  assert.equal(missingRes.status, 404);

  // 6. Authenticated GET returns sandboxed HTML with exact CSP + nosniff and strips <base>.
  const okRes = await fetch(`${baseUrl}${artifact.httpPath}`, {
    headers: { Authorization: `Bearer ${adminCred.secret}` },
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(okRes.headers.get('content-security-policy'), STANDALONE_HTML_HTTP_CSP);
  assert.equal(okRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(okRes.headers.get('cache-control'), 'private, no-store');
  assert.doesNotMatch(okRes.headers.get('content-security-policy') ?? '', /allow-same-origin/i);
  const body = await okRes.text();
  assert.match(body, /<h1>Bench<\/h1>/);
  assert.match(body, /window\.__ran = true;/);
  assert.match(body, /frame-src 'none'/);
  assert.match(body, /<iframe[^>]*sandbox="allow-scripts"[^>]*srcdoc="/);
  assert.doesNotMatch(body, /evil\.example/i);
  assert.doesNotMatch(body, /<base\b/i);
});
