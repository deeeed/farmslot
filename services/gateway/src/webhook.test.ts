process.env.NODE_TEST_CONTEXT = '1';

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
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

const { handleGitHubWebhook, handleJiraWebhook, setGitHubRuleEventRouter } =
  await import('./webhook.js');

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
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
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
