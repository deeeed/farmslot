// Real publication entry, project config, routing file and GitHub HTTP client; only GitHub's
// server is a local one.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, test } from 'node:test';

import {
  GITHUB_ACCOUNTS_BY_OWNER_ENV,
  GitHubAccountRoutingError,
  githubAccountsRoutingPath,
} from '@farmslot/protocol/node/github-account-routing';

import { startGitHubFixture } from '../integrations/github-test-fixtures.js';

const home = mkdtempSync(path.join(os.tmpdir(), 'publication-account-'));
const projects = path.join(home, 'fixture-projects');
mkdirSync(path.join(projects, 'account-fixture'), { recursive: true });
writeFileSync(
  path.join(projects, 'account-fixture', 'project.json'),
  JSON.stringify({ name: 'account-fixture', ci: { repo: 'personal/app' } }),
);
const fixture = await startGitHubFixture((request) =>
  request.method === 'POST' && request.path.endsWith('/pulls')
    ? { body: { html_url: 'https://github.com/personal/app/pull/7' } }
    : request.path === '/graphql'
      ? {
          body: {
            data: {
              repository: {
                pullRequest: {
                  number: 7,
                  state: 'OPEN',
                  headRefName: 'fix/a',
                  headRefOid: 'a'.repeat(40),
                },
              },
            },
          },
        }
      : { status: 404, body: { message: 'Not Found' } },
);
process.env.FARMSLOT_HOME = home;
process.env.FARMSLOT_PROJECTS_DIR = projects;
process.env.FARMSLOT_GITHUB_API_URL = fixture.origin;
delete process.env[GITHUB_ACCOUNTS_BY_OWNER_ENV];

const { github } = await import('../integrations/github-client.js');
const { createRun, getRun, updateRun } = await import('../runs/store.js');
const { deleteTestRunIfPresent, makeReadyGatePackage } =
  await import('../run-engine/test-fixtures.js');
const { publishCompletionPackage, runCompletionPipeline } = await import('./orchestrator.js');

const routingFile = githubAccountsRoutingPath();
const writeRouting = (accounts: Record<string, string>) => {
  mkdirSync(path.dirname(routingFile), { recursive: true });
  writeFileSync(routingFile, JSON.stringify(accounts));
};
const createPr = () =>
  github.prCreate(
    'personal/app',
    { base: 'main', head: 'fix/a', title: 'fix: a', body: 'Body', draft: true },
    { force: true },
  );
const refusal = (error: unknown) => {
  assert.ok(error instanceof GitHubAccountRoutingError, String(error));
  assert.match(error.message, /"personal" has no mapped account/);
  assert.match(error.message, /github-accounts\.json/);
  return true;
};

afterEach(() => {
  rmSync(routingFile, { force: true });
  fixture.requests.length = 0;
});
after(async () => {
  await fixture.close();
  rmSync(home, { recursive: true, force: true });
});

test('publication refuses an unmapped owner before any GitHub request', async (t) => {
  writeRouting({ 'work-org': 'work-user' });
  const run = createRun({
    flowType: 'dev',
    project: 'account-fixture',
    ticketOrPr: 'PROJ-1',
    branch: 'fix/a',
  });
  t.after(() => deleteTestRunIfPresent(run.id));
  await assert.rejects(
    publishCompletionPackage(run.id, makeReadyGatePackage({ branch: 'fix/a' })),
    refusal,
  );
  assert.equal(fixture.requests.length, 0);
  assert.equal(getRun(run.id)?.engineState?.publishGate?.publicationStatus, 'publish_failed');
});

test('completion refuses an unmapped owner before it pushes to a linked PR', async (t) => {
  writeRouting({ 'work-org': 'work-user' });
  const taskDir = mkdtempSync(path.join(home, 'task-'));
  writeFileSync(path.join(taskDir, 'TASK.md'), '# task\n');
  const run = createRun({
    flowType: 'dev',
    project: 'account-fixture',
    ticketOrPr: 'PROJ-2',
    branch: 'fix/a',
  });
  t.after(() => deleteTestRunIfPresent(run.id));
  updateRun(run.id, { prNumber: 7, taskFile: path.join(taskDir, 'TASK.md') });
  await assert.rejects(runCompletionPipeline(run.id, { skipRetrospective: true }), refusal);
  assert.ok(
    fixture.requests.every((request) => request.method === 'GET' || request.path === '/graphql'),
  );
});

test('every repository write refuses an unmapped owner; reads keep the ambient account', async () => {
  writeRouting({ 'work-org': 'work-user' });
  for (const write of [
    createPr,
    () => github.prEdit('personal/app', 7, { title: 'fix: b' }),
    () => github.prComment('personal/app', 7, 'Comment'),
    () => github.prReady('personal/app', 7),
    () => github.rest('PATCH', 'repos/personal/app/issues/comments/1', { body: { body: 'b' } }),
    () => github.rest('POST', '/repos/personal/app/pulls/7/comments', { body: { body: 'b' } }),
    () =>
      github.graphql(
        'mutation($id: ID!) { resolveReviewThread(input: {threadId: $id}) { thread { id } } }',
        { id: 'T_1' },
        { repo: 'personal/app' },
      ),
  ])
    await assert.rejects(async () => write(), refusal);
  assert.equal(fixture.requests.length, 0);
  await assert.rejects(github.rest('GET', 'repos/personal/app/pulls/7'), /Not Found|404/);
  assert.equal(fixture.requests.length, 1);
});

test('a mapped owner, a "*" default and an absent file all publish', async () => {
  const configured: Array<Record<string, string> | undefined> = [
    { Personal: 'me' },
    { '*': 'me' },
    undefined,
  ];
  for (const accounts of configured) {
    if (accounts) writeRouting(accounts);
    else rmSync(routingFile, { force: true });
    assert.match(await createPr(), /\/pull\/7\s*$/);
  }
  assert.equal(fixture.requests.filter((request) => request.method === 'POST').length, 3);
});
