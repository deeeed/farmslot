// Real route, authorizer, run store, project config and GitHub HTTP client; only GitHub's
// server is a local one.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import {
  Methods,
  reviewDiffHash,
  reviewSnapshotIdentityText,
  type Run,
  type RunAdoptPublishedPrResult,
} from '@farmslot/protocol';

import { GatewayClient } from '../../../../../packages/cli/src/gateway-client.js';
import { startGitHubFixture } from '../../integrations/github-test-fixtures.js';

const home = mkdtempSync(path.join(os.tmpdir(), 'adopt-service-'));
const projects = path.join(home, 'fixture-projects');
mkdirSync(path.join(projects, 'adoption-fixture'), { recursive: true });
writeFileSync(
  path.join(projects, 'adoption-fixture', 'project.json'),
  JSON.stringify({ name: 'adoption-fixture', ci: { repo: 'owner/repo' } }),
);
process.env.FARMSLOT_HOME = home;
process.env.FARMSLOT_PROJECTS_DIR = projects;

const reviewedHead = 'a'.repeat(40);
const prHead = 'b'.repeat(40);
const reviewedDiff = [
  'diff --git a/src/order.ts b/src/order.ts',
  'index 1111111..2222222 100644',
  '--- a/src/order.ts',
  '+++ b/src/order.ts',
  '@@ -1,2 +1,2 @@',
  ' const a = 1;',
  '-const sheet = old();',
  '+const sheet = configured();',
  '',
].join('\n');
let publishedDiff = reviewedDiff;

const github = await startGitHubFixture((request) => {
  if (request.path.includes('/compare/')) return { body: publishedDiff };
  if (request.path.endsWith('/pulls/541/commits'))
    return { body: [{ sha: reviewedHead }, { sha: prHead }] };
  if (request.path.endsWith('/pulls/541'))
    return {
      body: {
        number: 541,
        html_url: 'https://github.com/owner/repo/pull/541',
        state: 'open',
        merged_at: null,
        draft: false,
        base: { sha: 'e'.repeat(40), repo: { full_name: 'owner/repo' } },
        head: { sha: prHead, ref: 'fix/feature', repo: { full_name: 'owner/repo' } },
      },
    };
  if (request.path === '/graphql')
    return {
      body: {
        data: {
          repository: {
            pullRequests: { totalCount: 0, nodes: [], pageInfo: { hasNextPage: false } },
          },
        },
      },
    };
  return { body: [] };
});
process.env.FARMSLOT_GITHUB_API_URL = github.origin;

const { createGatewayAuthRuntime, initializeGatewayIdentity } =
  await import('../../security/auth.js');
const { createWebSocketServer, resetServerGlobalsForTests } = await import('../../server.js');
const { createRun, getRun, updateRun } = await import('../../runs/store.js');
const { deleteTestRunIfPresent, makeReadyGatePackage } =
  await import('../../run-engine/test-fixtures.js');

resetServerGlobalsForTests();
const runtime = createGatewayAuthRuntime({
  FARMSLOT_HOME: home,
  FARMSLOT_GATEWAY_AUTH_MODE: 'none',
});
initializeGatewayIdentity(runtime, { host: '127.0.0.1' });
const admin = [{ role: 'admin' as const, scope: { kind: 'global' as const } }];
const operator = [{ role: 'operator' as const, scope: { kind: 'global' as const } }];
const service = runtime.writer.createPrincipal(
  { type: 'service', displayName: 'Fixture automation' },
  admin,
);
const limited = runtime.writer.createPrincipal(
  { type: 'service', displayName: 'Fixture operator service' },
  operator,
);
const person = runtime.writer.createPrincipal(
  { type: 'person', displayName: 'Fixture person' },
  admin,
);
const serviceCredential = runtime.writer.issueCredential(service.id, 'automation');
const limitedCredential = runtime.writer.issueCredential(limited.id, 'limited');
const personCredential = runtime.writer.issueCredential(person.id, 'person');

const server = createServer();
const wss = createWebSocketServer(server, runtime);
let client: (token: string) => GatewayClient;

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  client = (token) =>
    new GatewayClient({
      url: `ws://127.0.0.1:${address.port}`,
      timeout: 4000,
      credential: { token },
    });
});

after(async () => {
  for (const socket of wss.clients) socket.terminate();
  await new Promise<void>((resolve) => wss.close(() => resolve()));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await github.close();
  resetServerGlobalsForTests();
  rmSync(home, { recursive: true, force: true });
});

function gatedRun(t: test.TestContext): Run {
  publishedDiff = reviewedDiff;
  const taskDir = mkdtempSync(path.join(home, 'task-'));
  const diffPath = 'artifacts/publication-packages/reviewed.diff';
  mkdirSync(path.join(taskDir, 'artifacts', 'publication-packages'), { recursive: true });
  writeFileSync(path.join(taskDir, diffPath), reviewedDiff);
  writeFileSync(path.join(taskDir, 'TASK.md'), '# task\n');
  const run = createRun({
    flowType: 'dev',
    project: 'adoption-fixture',
    ticketOrPr: 'MANUAL-000303',
    branch: 'fix/feature',
  });
  t.after(() => deleteTestRunIfPresent(run.id));
  const reviewSnapshot = {
    source: 'local-git' as const,
    baseRef: 'origin/main',
    baseSha: 'c'.repeat(40),
    headSha: reviewedHead,
    diffHash: reviewDiffHash(reviewSnapshotIdentityText(reviewedDiff, [])),
    diffStat: { files: 1, additions: 1, deletions: 1 },
    diffPath,
    capturedAt: '2026-12-27T00:00:00.000Z',
  };
  const prPackage = makeReadyGatePackage({
    headSha: reviewedHead,
    branch: 'fix/feature',
    reviewSnapshot,
    reviewPolicy: { minimumReviews: 1, requestedBy: 'dispatch' },
  });
  return updateRun(run.id, {
    status: 'blocked',
    taskFile: path.join(taskDir, 'TASK.md'),
    engineState: {
      generation: 1,
      publishGate: {
        packageId: prPackage.id,
        packageHash: prPackage.packageHash,
        publicationStatus: 'not_published',
        reviews: [
          {
            id: 'review-1',
            source: 'human-gate',
            mode: 'cold',
            loopNumber: 1,
            reviewerSessionId: 'session-1',
            reviewedHeadSha: reviewedHead,
            reviewedReviewSubjectHash: prPackage.reviewSubjectHash,
            reviewSnapshot,
            verdict: 'pass',
            unresolvedCount: 0,
          },
        ],
      },
    },
    decisions: [
      {
        id: 'publish-wait',
        type: 'engine_human_gate',
        title: 'Publish',
        description: '',
        createdAt: new Date().toISOString(),
        actions: [{ id: 'approve-publish', label: 'Publish', style: 'primary' }],
        payload: {
          kind: 'ready',
          prPackage,
          prNumber: null,
          repo: 'owner/repo',
          diffStat: { files: 1, additions: 1, deletions: 1 },
          workerReport: '',
          branch: 'fix/feature',
        },
      },
    ],
  });
}

const adopt = (token: string, run: Run, extra: Record<string, unknown> = {}) =>
  client(token).call<RunAdoptPublishedPrResult>(Methods.RUN_ADOPT_PUBLISHED_PR, {
    runId: run.id,
    prRef: 'https://github.com/owner/repo/pull/541',
    ...extra,
  });
const attestation = {
  headSha: prHead,
  reason: 'Reviewed outside the pipeline.',
  attestReviewedPublication: true,
};

test('a global-admin service adopts a verified content match and is named in the receipt', async (t) => {
  const run = gatedRun(t);
  const result = await adopt(serviceCredential.secret, run);
  assert.equal(result.receipt.match?.type, 'content-match');
  assert.equal(result.receipt.headSha, prHead);
  assert.deepEqual(result.receipt.approver, {
    principalId: service.id,
    displayName: 'Fixture automation',
    credentialId: serviceCredential.record.id,
    subjectKind: 'service',
  });
  assert.deepEqual(
    getRun(run.id)?.engineState?.publishGate?.humanPublicationAdoption,
    result.receipt,
  );
  const retry = await adopt(serviceCredential.secret, run);
  assert.deepEqual(retry.receipt, result.receipt);
});

test('a service cannot attest, a non-admin cannot adopt, and a mismatch still refuses', async (t) => {
  const run = gatedRun(t);
  const untouched = structuredClone(getRun(run.id));
  for (const extra of [attestation, { headSha: prHead }, { attestReviewedPublication: false }])
    await assert.rejects(
      adopt(serviceCredential.secret, run, extra),
      /active person device session/,
      JSON.stringify(extra),
    );
  await assert.rejects(adopt(limitedCredential.secret, run), /Denied/);
  publishedDiff = reviewedDiff.replace('configured()', 'somethingElse()');
  await assert.rejects(
    adopt(serviceCredential.secret, run),
    /does not match the reviewed patch.*src\/order\.ts/s,
  );
  assert.deepEqual(getRun(run.id), untouched);
});

test('a service cannot continue a run on the receipt of a person attestation', async (t) => {
  const run = gatedRun(t);
  publishedDiff = reviewedDiff.replace('configured()', 'somethingElse()');
  const older = gatedRun(t);
  publishedDiff = reviewedDiff.replace('configured()', 'somethingElse()');
  const grant = await runtime.writer.exchangePersonCredential(personCredential.secret, {
    deviceName: 'Adoption fixture',
    deviceKind: 'cli',
  });
  const attested = await adopt(grant.accessToken, run, attestation);
  assert.equal(attested.receipt.match?.type, 'attested');
  assert.equal(attested.receipt.approver.subjectKind, undefined);
  await assert.rejects(adopt(serviceCredential.secret, run), /only a person may continue it/);

  // The current head matches, but the person attested an older one.
  publishedDiff = reviewedDiff;
  const historical = await adopt(grant.accessToken, older, {
    ...attestation,
    headSha: reviewedHead,
  });
  assert.equal(historical.receipt.match?.type, 'content-match');
  assert.equal(historical.receipt.headSha, reviewedHead);
  await assert.rejects(adopt(serviceCredential.secret, older), /only a person may continue it/);
  assert.deepEqual(
    getRun(run.id)?.engineState?.publishGate?.humanPublicationAdoption,
    attested.receipt,
  );
});
