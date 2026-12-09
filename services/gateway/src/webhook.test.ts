process.env.NODE_TEST_CONTEXT = '1';

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import test, { mock } from 'node:test';

import type { Principal, ProjectConfig } from '@farmslot/protocol';

import { getQueueSnapshot, removeItem } from './backlog/dispatch-queue.js';
import * as fleet from './fleet/state.js';

let mockProjects: ProjectConfig[] = [];

mock.module('./fleet/state.js', {
  namedExports: {
    ...fleet,
    loadProjectConfigs: async () => mockProjects,
  },
});

const {
  handleGitHubWebhook,
  handleJiraWebhook,
  MAX_WEBHOOK_BODY_BYTES,
  readBody,
  setGitHubRuleEventRouter,
} = await import('./webhook.js');

const ADMIN_SERVICE_PRINCIPAL: Principal = {
  id: 'svc-webhook-admin',
  subject: { type: 'service', displayName: 'webhook-ingress' },
  roles: [{ role: 'admin', scope: { kind: 'global' } }],
};

function resolveTestPrincipal(principalId: string) {
  if (principalId === ADMIN_SERVICE_PRINCIPAL.id) {
    return { ok: true as const, principal: ADMIN_SERVICE_PRINCIPAL };
  }
  return { ok: false as const, reason: 'missing_principal' as const };
}

function makeProject(overrides: Partial<ProjectConfig> = {}): ProjectConfig {
  return {
    name: 'webhook-test-project',
    repoUrl: 'https://github.com/owner/repo',
    defaultBranch: 'main',
    paths: { runtimeDir: '', artifactDir: '' },
    defaults: {},
    hooks: {},
    health: {},
    ci: { repo: 'owner/repo', watchChecks: [], checkGroups: [], botPatterns: [] },
    jira: { project: 'PROJ' },
    ...overrides,
  };
}

function signGitHub(body: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

async function startWebhookServer(t: test.TestContext): Promise<string> {
  const server = createServer((req, res) => {
    const handler =
      req.url === '/webhook/jira'
        ? handleJiraWebhook(req, res, resolveTestPrincipal)
        : handleGitHubWebhook(req, res, resolveTestPrincipal);
    void handler.catch((error: unknown) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(error) }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(
    () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  const address = server.address();
  assert(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

test('GitHub webhook fails closed when github_secret is omitted or blank', async (t) => {
  t.after(() => setGitHubRuleEventRouter(undefined));
  let routed = 0;
  setGitHubRuleEventRouter(async () => {
    routed += 1;
    return 'rules';
  });
  const baseUrl = await startWebhookServer(t);
  const body = JSON.stringify({
    repository: { full_name: 'owner/repo' },
    action: 'opened',
    pull_request: {
      number: 101,
      head: { ref: 'feat/test', repo: { full_name: 'owner/repo' } },
    },
  });
  const queuedBefore = getQueueSnapshot().length;

  for (const webhooks of [
    undefined,
    { github_principal_id: ADMIN_SERVICE_PRINCIPAL.id },
    { github_secret: '   ', github_principal_id: ADMIN_SERVICE_PRINCIPAL.id },
  ]) {
    mockProjects = [makeProject({ webhooks })];

    const unsigned = await fetch(`${baseUrl}/webhook/github`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    assert.equal(unsigned.status, 401);
    assert.deepEqual(await unsigned.json(), { error: 'Webhook secret not configured' });

    const withSignature = await fetch(`${baseUrl}/webhook/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': signGitHub(body, 'arbitrary-secret'),
      },
      body,
    });
    assert.equal(withSignature.status, 401);
    assert.deepEqual(await withSignature.json(), { error: 'Webhook secret not configured' });
  }

  assert.equal(routed, 0, 'Unconfigured secrets must never route events to PR rules');
  assert.equal(getQueueSnapshot().length, queuedBefore);
});

test('GitHub webhook rejects missing, invalid, and multi-byte signatures with 401', async (t) => {
  t.after(() => setGitHubRuleEventRouter(undefined));
  let routed = 0;
  setGitHubRuleEventRouter(async () => {
    routed += 1;
    return 'rules';
  });
  mockProjects = [
    makeProject({
      webhooks: {
        github_secret: 'gh-secret-123',
        github_principal_id: ADMIN_SERVICE_PRINCIPAL.id,
      },
    }),
  ];
  const baseUrl = await startWebhookServer(t);
  const body = JSON.stringify({
    repository: { full_name: 'owner/repo' },
    action: 'opened',
    pull_request: {
      number: 102,
      head: { ref: 'feat/sig', repo: { full_name: 'owner/repo' } },
    },
  });
  const validSig = signGitHub(body, 'gh-secret-123');
  // Same UTF-16 length as validSig, but different UTF-8 byte length.
  const multiByteSig = `sha256=${'é'.repeat(validSig.length - 'sha256='.length)}`;
  assert.equal(multiByteSig.length, validSig.length);

  for (const sig of [undefined, '', 'sha256=invalid', signGitHub(body, 'wrong'), multiByteSig]) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (sig !== undefined) headers['x-hub-signature-256'] = sig;
    const response = await fetch(`${baseUrl}/webhook/github`, {
      method: 'POST',
      headers,
      body,
    });
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: 'Invalid signature' });
  }
  assert.equal(routed, 0);
});

test('Jira webhook fails closed when jira_secret is omitted, rejects bad bearer tokens, and queues valid requests', async (t) => {
  const baseUrl = await startWebhookServer(t);
  const body = JSON.stringify({
    issue: {
      key: 'PROJ-42',
      fields: {
        issuetype: { name: 'Bug' },
        summary: 'Fix webhook auth',
      },
    },
    changelog: {
      items: [{ field: 'status', toString: 'Ready for Dev' }],
    },
  });
  const queuedBefore = getQueueSnapshot().length;

  // Missing or blank secret fails closed with 401.
  for (const webhooks of [
    undefined,
    { jira_principal_id: ADMIN_SERVICE_PRINCIPAL.id },
    { jira_secret: '  ', jira_principal_id: ADMIN_SERVICE_PRINCIPAL.id },
  ]) {
    mockProjects = [makeProject({ webhooks })];
    const noAuth = await fetch(`${baseUrl}/webhook/jira`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    assert.equal(noAuth.status, 401);
    assert.deepEqual(await noAuth.json(), { error: 'Webhook secret not configured' });

    const withAuth = await fetch(`${baseUrl}/webhook/jira`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer anything',
      },
      body,
    });
    assert.equal(withAuth.status, 401);
    assert.deepEqual(await withAuth.json(), { error: 'Webhook secret not configured' });
  }
  assert.equal(getQueueSnapshot().length, queuedBefore);

  // Configured secret requires exact Bearer match (constant-time, UTF-8 safe).
  const secret = 'jira-secret-456';
  mockProjects = [
    makeProject({
      webhooks: {
        jira_secret: secret,
        jira_principal_id: ADMIN_SERVICE_PRINCIPAL.id,
      },
    }),
  ];
  const expectedBearer = `Bearer ${secret}`;
  const multiByteBearer = `Bearer ${'é'.repeat(secret.length)}`;
  assert.equal(multiByteBearer.length, expectedBearer.length);

  for (const auth of [undefined, '', 'Bearer wrong', secret, multiByteBearer]) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (auth !== undefined) headers.authorization = auth;
    const response = await fetch(`${baseUrl}/webhook/jira`, {
      method: 'POST',
      headers,
      body,
    });
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: 'Invalid authorization' });
  }
  assert.equal(getQueueSnapshot().length, queuedBefore);

  const valid = await fetch(`${baseUrl}/webhook/jira`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: expectedBearer,
    },
    body,
  });
  assert.equal(valid.status, 200);
  const queued = (await valid.json()) as {
    queued?: boolean;
    itemId?: string;
    flowType?: string;
    ticketOrPr?: string;
  };
  assert.equal(queued.queued, true);
  assert.equal(queued.flowType, 'fix-bug');
  assert.equal(queued.ticketOrPr, 'PROJ-42');
  assert(typeof queued.itemId === 'string');
  t.after(() => {
    if (queued.itemId) removeItem(queued.itemId);
  });
});

test('GitHub legacy auto-dispatch ignores external and deleted fork PRs by default and queues same-repo PRs', async (t) => {
  t.after(() => setGitHubRuleEventRouter(undefined));
  setGitHubRuleEventRouter(async () => 'legacy');
  const secret = 'fork-guard-secret';
  mockProjects = [
    makeProject({
      webhooks: {
        github_secret: secret,
        github_principal_id: ADMIN_SERVICE_PRINCIPAL.id,
      },
    }),
  ];
  const baseUrl = await startWebhookServer(t);
  const queuedBefore = getQueueSnapshot().length;

  const postPr = async (pullRequest: Record<string, unknown>) => {
    const body = JSON.stringify({
      repository: { full_name: 'owner/repo' },
      action: 'opened',
      pull_request: pullRequest,
    });
    const response = await fetch(`${baseUrl}/webhook/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': signGitHub(body, secret),
      },
      body,
    });
    return { status: response.status, json: (await response.json()) as Record<string, unknown> };
  };

  // External fork PR is ignored by default.
  const externalFork = await postPr({
    number: 201,
    title: 'Untrusted fork PR',
    head: { ref: 'patch-1', repo: { full_name: 'contributor/repo' } },
  });
  assert.equal(externalFork.status, 200);
  assert.deepEqual(externalFork.json, {
    ignored: true,
    reason: 'external fork PRs are disabled',
  });

  // Deleted fork PR (head.repo === null) is ignored by default.
  const deletedFork = await postPr({
    number: 202,
    title: 'Deleted fork PR',
    head: { ref: 'patch-2', repo: null },
  });
  assert.equal(deletedFork.status, 200);
  assert.deepEqual(deletedFork.json, {
    ignored: true,
    reason: 'external fork PRs are disabled',
  });

  assert.equal(getQueueSnapshot().length, queuedBefore);

  // Same-repo PR (case-insensitive repo match) is queued when signed.
  const sameRepo = await postPr({
    number: 203,
    title: 'Trusted branch PR',
    head: { ref: 'feat/safe', repo: { full_name: 'OWNER/REPO' } },
  });
  assert.equal(sameRepo.status, 200);
  assert.equal(sameRepo.json.queued, true);
  assert.equal(sameRepo.json.flowType, 'review-pr');
  assert.equal(sameRepo.json.ticketOrPr, 'owner/repo#203');
  const sameRepoItemId = sameRepo.json.itemId;
  assert(typeof sameRepoItemId === 'string');
  t.after(() => removeItem(sameRepoItemId));

  // Explicit opt-in via allow_fork_prs allows external fork PRs on legacy auto-dispatch.
  mockProjects = [
    makeProject({
      webhooks: {
        github_secret: secret,
        github_principal_id: ADMIN_SERVICE_PRINCIPAL.id,
        allow_fork_prs: true,
      },
    }),
  ];
  const optedInFork = await postPr({
    number: 204,
    title: 'Opted-in fork PR',
    head: { ref: 'patch-3', repo: { full_name: 'contributor/repo' } },
  });
  assert.equal(optedInFork.status, 200);
  assert.equal(optedInFork.json.queued, true);
  assert.equal(optedInFork.json.ticketOrPr, 'owner/repo#204');
  const optedInItemId = optedInFork.json.itemId;
  assert(typeof optedInItemId === 'string');
  t.after(() => removeItem(optedInItemId));
});

test('GitHub fork PR on a rule-owned repo still routes to PR rules instead of legacy fallback', async (t) => {
  t.after(() => setGitHubRuleEventRouter(undefined));
  let routedPrNumber = 0;
  setGitHubRuleEventRouter(async (pr) => {
    routedPrNumber = pr.number;
    return 'rules';
  });
  const secret = 'rule-fork-secret';
  mockProjects = [
    makeProject({
      webhooks: {
        github_secret: secret,
        github_principal_id: ADMIN_SERVICE_PRINCIPAL.id,
      },
    }),
  ];
  const baseUrl = await startWebhookServer(t);
  const body = JSON.stringify({
    repository: { full_name: 'owner/repo' },
    action: 'opened',
    pull_request: {
      number: 301,
      title: 'External fork PR on rule-owned repo',
      head: { ref: 'patch-1', repo: { full_name: 'external/repo' } },
    },
  });
  const response = await fetch(`${baseUrl}/webhook/github`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': signGitHub(body, secret),
    },
    body,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { routed: 'rules', repository: 'owner/repo' });
  assert.equal(routedPrNumber, 301);
});

test('readBody enforces byte cap for under-limit, exact-limit, and oversized streams', async () => {
  const makeStream = (headers: Record<string, string> = {}) => {
    const emitter = new EventEmitter();
    let paused = false;
    const req = Object.assign(emitter, {
      headers,
      pause() {
        paused = true;
        return req;
      },
      isPaused: () => paused,
    });
    return req;
  };

  // Under limit succeeds.
  const underReq = makeStream();
  const underPromise = readBody(underReq, 16);
  underReq.emit('data', Buffer.from('hello '));
  underReq.emit('data', Buffer.from('world'));
  underReq.emit('end');
  assert.equal((await underPromise).toString('utf8'), 'hello world');

  // Exact limit succeeds.
  const exactReq = makeStream();
  const exactPromise = readBody(exactReq, 10);
  exactReq.emit('data', Buffer.alloc(6, 0x61));
  exactReq.emit('data', Buffer.alloc(4, 0x62));
  exactReq.emit('end');
  assert.equal((await exactPromise).length, 10);

  // Oversized chunk fails fast, pauses stream, and detaches listeners.
  const overReq = makeStream();
  const overPromise = readBody(overReq, 10);
  overReq.emit('data', Buffer.alloc(6, 0x61));
  overReq.emit('data', Buffer.alloc(5, 0x62));
  await assert.rejects(overPromise, { name: 'PayloadTooLargeError' });
  assert.equal(overReq.isPaused(), true);
  assert.equal(overReq.listenerCount('data'), 0);

  // Oversized Content-Length rejects immediately before reading data.
  const headerOverReq = makeStream({ 'content-length': '11' });
  await assert.rejects(readBody(headerOverReq, 10), { name: 'PayloadTooLargeError' });
  assert.equal(headerOverReq.isPaused(), true);
});

function buildPaddedJsonPayload(prefix: string, targetBytes: number): string {
  const suffix = '"}';
  const padLength = targetBytes - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
  assert(padLength >= 0, 'targetBytes must accommodate JSON envelope');
  const payload = `${prefix}${'x'.repeat(padLength)}${suffix}`;
  assert.equal(Buffer.byteLength(payload), targetBytes);
  return payload;
}

function sendPostRequest(
  url: string,
  chunks: Buffer[],
  options: { contentLength?: number; timeoutMs?: number } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let lastReqError: Error | undefined;
    const finishResolve = (value: { status: number; body: string }) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const finishReject = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const headers: Record<string, string | number> = {
      'content-type': 'application/json',
    };
    if (options.contentLength !== undefined) {
      headers['content-length'] = options.contentLength;
    } else {
      headers['transfer-encoding'] = 'chunked';
    }
    const req = httpRequest(url, { method: 'POST', headers }, (res) => {
      const resChunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => resChunks.push(chunk));
      res.on('aborted', () => {
        finishReject(lastReqError ?? new Error('Response aborted before completion'));
      });
      res.on('end', () => {
        finishResolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(resChunks).toString('utf8'),
        });
      });
    });
    req.setTimeout(options.timeoutMs ?? 5_000, () => {
      req.destroy(new Error('Webhook request timed out waiting for response'));
    });
    req.on('error', (err) => {
      lastReqError = err;
      const code = (err as NodeJS.ErrnoException).code;
      // Allow an in-flight upload write error while waiting for an already-sent 413 response;
      // if the socket closes without completing the response, the close handler rejects immediately.
      if (code === 'EPIPE' || code === 'ECONNRESET') return;
      finishReject(err);
    });
    req.on('close', () => {
      if (!settled) {
        finishReject(
          lastReqError ?? new Error('Connection closed before complete HTTP response arrived'),
        );
      }
    });
    for (const chunk of chunks) {
      if (req.destroyed) break;
      req.write(chunk);
    }
    if (!req.destroyed) req.end();
  });
}

test('GitHub and Jira webhooks accept exact 2 MiB bodies and reject >2 MiB bodies with 413 before auth', async (t) => {
  t.after(() => setGitHubRuleEventRouter(undefined));
  let routed = 0;
  setGitHubRuleEventRouter(async () => {
    routed += 1;
    return 'rules';
  });
  mockProjects = [
    makeProject({
      webhooks: {
        github_secret: 'gh-cap-secret',
        github_principal_id: ADMIN_SERVICE_PRINCIPAL.id,
        jira_secret: 'jira-cap-secret',
        jira_principal_id: ADMIN_SERVICE_PRINCIPAL.id,
      },
    }),
  ];
  const baseUrl = await startWebhookServer(t);

  // Exact 2 MiB JSON body passes the body cap and proceeds to signature verification (401).
  const exactPayload = buildPaddedJsonPayload(
    '{"repository":{"full_name":"owner/repo"},"pad":"',
    MAX_WEBHOOK_BODY_BYTES,
  );
  const exactRes = await fetch(`${baseUrl}/webhook/github`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: exactPayload,
  });
  assert.equal(exactRes.status, 401);
  assert.deepEqual(await exactRes.json(), { error: 'Invalid signature' });

  // 2 MiB + 1 byte with Content-Length is rejected with 413 before signature check.
  const overBuf = Buffer.from(
    buildPaddedJsonPayload(
      '{"repository":{"full_name":"owner/repo"},"pad":"',
      MAX_WEBHOOK_BODY_BYTES + 1,
    ),
    'utf8',
  );
  const ghOverRes = await sendPostRequest(`${baseUrl}/webhook/github`, [overBuf], {
    contentLength: overBuf.length,
  });
  assert.equal(ghOverRes.status, 413);
  assert.deepEqual(JSON.parse(ghOverRes.body), {
    error: 'Payload too large',
    maxBytes: MAX_WEBHOOK_BODY_BYTES,
  });

  // Jira webhook also rejects oversized payloads with 413 before auth.
  const jiraOverRes = await sendPostRequest(`${baseUrl}/webhook/jira`, [overBuf], {
    contentLength: overBuf.length,
  });
  assert.equal(jiraOverRes.status, 413);
  assert.deepEqual(JSON.parse(jiraOverRes.body), {
    error: 'Payload too large',
    maxBytes: MAX_WEBHOOK_BODY_BYTES,
  });

  // Chunked streaming payload without Content-Length exceeding 2 MiB returns 413.
  const halfMiB = Buffer.alloc(512 * 1024, 0x61);
  const chunkedRes = await sendPostRequest(`${baseUrl}/webhook/github`, [
    halfMiB,
    halfMiB,
    halfMiB,
    halfMiB,
    Buffer.from('overflow'),
  ]);
  assert.equal(chunkedRes.status, 413);
  assert.deepEqual(JSON.parse(chunkedRes.body), {
    error: 'Payload too large',
    maxBytes: MAX_WEBHOOK_BODY_BYTES,
  });

  assert.equal(routed, 0);
});
