// Scheduled submission rechecks through the production GitHub reader and a local HTTP GitHub.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, mock, test, type TestContext } from 'node:test';

import {
  type GitHubFixtureResponse,
  startGitHubFixture,
} from '../integrations/github-test-fixtures.js';

import { PRRuleService } from './service.js';
import { PRRuleStore } from './store.js';
import { submissionAwaitsStart } from './submissions.js';

const repo = 'owner/repo';
const base = 'c'.repeat(40);
let head = 'a'.repeat(40);
let states = new Map<number, string>();
let outage: GitHubFixtureResponse | undefined;
/** Runs after GitHub took its picture of the PR and before the reply is sent. */
let duringRead: (() => Promise<unknown>) | undefined;

const github = await startGitHubFixture(async (request) => {
  if (request.path === '/user') return { body: { login: 'reader' } };
  if (outage) return outage;
  const { variables } = request.json as { variables: { id?: string; number?: number } };
  if (variables.id) return { body: { data: { node: { headRefOid: head, baseRefOid: base } } } };
  const number = variables.number!;
  const pullRequest = {
    id: `PR_${number}`,
    number,
    title: 'Fixture',
    state: states.get(number) ?? 'OPEN',
    updatedAt: '2026-01-01T00:00:00Z',
    reviewDecision: null,
    viewerLatestReview: null,
    viewerLatestReviewRequest: null,
    isDraft: false,
    headRefOid: head,
    baseRefOid: base,
    baseRefName: 'main',
    headRefName: 'change',
    author: { login: 'author' },
    repository: { nameWithOwner: repo },
    labels: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
  };
  await duringRead?.();
  return { body: { data: { repository: { pullRequest } } } };
});
process.env.FARMSLOT_GITHUB_API_URL = github.origin;
process.env.FARMSLOT_GITHUB_FIXTURE_TOKEN = 'fixture-only';
mock.timers.enable({ apis: ['Date'], now: Date.now() });
after(() => {
  mock.timers.reset();
  return github.close();
});
afterEach(() => {
  head = 'a'.repeat(40);
  states = new Map();
  outage = undefined;
  duringRead = undefined;
});

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'merged-submissions-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'rules.json');
  const store = await PRRuleStore.load(file);
  const team = await store.saveTeam('owner', {
    name: 'Team',
    account: { host: 'github.com', login: 'reader' },
    sources: [{ kind: 'repository', repo }],
    predicate: { kind: 'compare', field: 'draft', operator: 'equals', value: false },
    repositories: [],
    githubTeams: [],
    notificationPrincipalIds: [],
  });
  const serviceFor = (current: PRRuleStore) =>
    new PRRuleService(
      current,
      () => true,
      () => {},
    );
  const submit = (number: number, key = `request-${number}`) =>
    store.submit('owner', {
      teamId: team.id,
      pr: { host: 'github.com', repo, number },
      autoStart: false,
      idempotencyKey: key,
      source: { client: 'test' },
      review: { mode: 'cold' },
    });
  return { file, store, team, submit, service: serviceFor(store), serviceFor };
}

/** GraphQL queries GitHub receives during `work`. */
async function queriesDuring(work: () => Promise<unknown>): Promise<number> {
  const count = () => github.requests.filter((request) => request.path === '/graphql').length;
  const before = count();
  await work();
  return count() - before;
}

/** GraphQL queries the next 30 s sweep sends. */
function sweep(service: PRRuleService): Promise<number> {
  mock.timers.tick(30_000);
  return queriesDuring(() => service.tick());
}

test('merged PRs are read once, however many are stuck, and forgotten when they end', async (t) => {
  const f = await fixture(t);
  const merged = [];
  for (let number = 1; number <= 8; number += 1) {
    states.set(number, 'MERGED');
    merged.push(await f.submit(number));
  }
  const open = await f.submit(100);
  assert.equal(await sweep(f.service), 18);
  assert.equal(await sweep(f.service), 2, 'only the open PR keeps its cadence');
  assert.equal(await sweep(f.service), 2);
  for (const { id } of merged)
    assert.match(f.store.submission(id, 'owner').error ?? '', /state equals: did not match/);
  assert.equal(f.store.submission(open.id, 'owner').error, undefined);

  assert.equal(f.service.mergedSubmissions.size, 8);
  for (const { id } of merged)
    await f.store.cancelSubmission('owner', id, f.store.submission(id, 'owner').revision);
  assert.equal(await sweep(f.service), 2);
  assert.equal(f.service.mergedSubmissions.size, 0, 'ended requests are forgotten');
});

test('a restart reads each merged PR once more', async (t) => {
  const f = await fixture(t);
  states.set(1, 'MERGED');
  await f.submit(1);
  await f.submit(2);
  await sweep(f.service);
  const restarted = f.serviceFor(await PRRuleStore.load(f.file));
  assert.equal(await sweep(restarted), 4);
  assert.equal(await sweep(restarted), 2);
});

test('a PR that merges after its open read loses admission on the next sweep', async (t) => {
  const f = await fixture(t);
  const { id } = await f.submit(1);
  duringRead = async () => states.set(1, 'MERGED');
  assert.equal(await sweep(f.service), 2);
  const { intentId } = f.store.submission(id, 'owner');
  assert(intentId);
  assert.equal(f.store.intent(intentId)?.contributions[0].eligible, true);
  assert.equal(await sweep(f.service), 2, 'the open read did not settle it');
  assert.equal(f.store.intent(intentId)?.contributions[0].eligible, false);
  assert.match(f.store.submission(id, 'owner').error ?? '', /state equals: did not match/);
  assert.equal(await sweep(f.service), 0);
  await assert.rejects(f.service.decideReview('owner', intentId, 'accept'), /No current matching/);
});

test('a closed PR keeps its cadence and is admitted again after it reopens', async (t) => {
  const f = await fixture(t);
  states.set(1, 'CLOSED');
  const { id } = await f.submit(1);
  assert.equal(await sweep(f.service), 2);
  assert.equal(await sweep(f.service), 2);
  assert(f.store.submission(id, 'owner').error);
  states.set(1, 'OPEN');
  assert.equal(await sweep(f.service), 2);
  const reopened = f.store.submission(id, 'owner');
  assert.equal(reopened.error, undefined);
  assert(reopened.intentId);
});

test('GitHub errors, rate limits and a moving head never settle a submission', async (t) => {
  const f = await fixture(t);
  states.set(1, 'MERGED');
  const { id } = await f.submit(1);
  outage = { status: 502, body: { message: 'Bad gateway' } };
  assert((await sweep(f.service)) > 0);
  outage = {
    status: 403,
    headers: {
      'x-ratelimit-resource': 'graphql',
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': String(Math.ceil(Date.now() / 1000) + 3600),
    },
    body: { message: 'API rate limit exceeded' },
  };
  assert((await sweep(f.service)) > 0);
  assert.equal(await sweep(f.service), 0, 'the exhausted budget holds reads back');
  mock.timers.tick(3_600_000);
  outage = undefined;
  duringRead = async () => {
    head = 'b'.repeat(40);
  };
  assert.equal(await sweep(f.service), 2);
  assert.match(f.store.submission(id, 'owner').error ?? '', /changed during observation/);
  duringRead = undefined;
  assert.equal(await sweep(f.service), 2, 'the first complete merged read settles it');
  assert.match(f.store.submission(id, 'owner').error ?? '', /state equals: did not match/);
  assert.equal(await sweep(f.service), 0);
});

test('a team edit and a second request for the same PR each get their own read', async (t) => {
  const f = await fixture(t);
  states.set(1, 'MERGED');
  await f.submit(1);
  await sweep(f.service);
  const second = await f.submit(1, 'second-request');
  assert.equal(await sweep(f.service), 2);
  assert(f.store.submission(second.id, 'owner').error);
  assert.equal(await sweep(f.service), 0);
  await f.store.saveTeam(
    'owner',
    { ...f.team.config, name: 'Renamed' },
    f.team.id,
    f.team.revision,
  );
  assert.equal(await sweep(f.service), 4);
  assert.equal(await sweep(f.service), 0);
});

test('a merged read that a starting run overtook does not settle the submission', async (t) => {
  const f = await fixture(t);
  const { id } = await f.submit(1);
  await sweep(f.service);
  const intentId = f.store.submission(id, 'owner').intentId!;
  states.set(1, 'MERGED');
  duringRead = () => f.store.updateDispatch(intentId, { status: 'running', runId: 'run' });
  await sweep(f.service);
  assert.equal(f.store.intent(intentId)?.contributions[0].eligible, true);
  duringRead = undefined;
  await f.store.updateDispatch(intentId, { status: 'held', runId: undefined });
  assert.equal(await sweep(f.service), 2, 'released work is checked again before it can start');
  assert.equal(f.store.intent(intentId)?.contributions[0].eligible, false);
});

test('only the sweep skips a merged PR: a requested read still asks GitHub', async (t) => {
  const f = await fixture(t);
  states.set(1, 'MERGED');
  const { id } = await f.submit(1);
  await sweep(f.service);
  assert.equal(await sweep(f.service), 0);
  const refresh = () => f.service.refreshSubmission('owner', id);
  assert.equal(await queriesDuring(refresh), 2);
  assert.equal(await sweep(f.service), 0, 'the requested read is final too');

  outage = { status: 502, body: { message: 'Bad gateway' } };
  await refresh();
  outage = undefined;
  assert.equal(await sweep(f.service), 2, 'a failed read puts it back on the schedule');
  assert.equal(await sweep(f.service), 0);
});

test('starting a review reads the PR and refuses one that merged since the last sweep', async (t) => {
  const f = await fixture(t);
  const { id } = await f.submit(1);
  await sweep(f.service);
  const intentId = f.store.submission(id, 'owner').intentId!;
  states.set(1, 'MERGED');
  const start = () =>
    assert.rejects(f.service.decideReview('owner', intentId, 'accept'), /state equals/);
  assert.equal(await queriesDuring(start), 2);
  assert.equal(await sweep(f.service), 0);
});

test('a reloaded rule file is read again, whatever it says about a merged PR', async (t) => {
  const f = await fixture(t);
  const { id } = await f.submit(1);
  await sweep(f.service);
  const admitted = JSON.parse(await readFile(f.file, 'utf8'));
  states.set(1, 'MERGED');
  await sweep(f.service);
  assert.equal(await sweep(f.service), 0);
  const { revision, intentId } = f.store.submission(id, 'owner');

  // The older admission returns under the revision of the refusal.
  admitted.submissions[0].revision = revision;
  admitted.intents[0].contributions[0].submissionRevision = revision;
  await writeFile(f.file, JSON.stringify(admitted));
  await f.service.reload();
  assert.equal(f.store.intent(intentId!)?.contributions[0].eligible, true);
  assert.equal(await sweep(f.service), 2);
  assert.equal(f.store.intent(intentId!)?.contributions[0].eligible, false);
  assert.equal(await sweep(f.service), 0);

  // Another refusal under the same revision: only the reload itself tells them apart.
  const refused = JSON.parse(await readFile(f.file, 'utf8'));
  refused.submissions[0].error = 'Edited outside the gateway';
  await writeFile(f.file, JSON.stringify(refused));
  await f.service.reload();
  assert.equal(await sweep(f.service), 2);
  assert.match(f.store.submission(id, 'owner').error ?? '', /state equals/);
});

test('a merged PR requested and read during a sweep is remembered after it', async (t) => {
  const f = await fixture(t);
  await f.submit(1);
  states.set(2, 'MERGED');
  duringRead = async () => {
    duringRead = undefined;
    const { id } = await f.submit(2);
    await f.service.refreshSubmission('owner', id);
  };
  assert.equal(await sweep(f.service), 4);
  assert.equal(f.service.mergedSubmissions.size, 1);
  assert.equal(await sweep(f.service), 2, 'only the open PR is read again');
});

test('a merged read that a reload overtook does not hold back the PR now requested', async (t) => {
  const f = await fixture(t);
  states.set(1, 'MERGED');
  // The source review is gone, so the read of the merged PR ends in a refusal that names no PR.
  const sourceReview = { runId: 'gone', headSha: head };
  const { id } = await f.store.submit(
    'owner',
    {
      teamId: f.team.id,
      pr: { host: 'github.com', repo, number: 1 },
      autoStart: false,
      idempotencyKey: 'request',
      source: { client: 'test' },
      sourceReviewRunId: sourceReview.runId,
      review: { mode: 'cold', workflow: 'qa' },
    },
    sourceReview,
  );
  duringRead = async () => {
    duringRead = undefined;
    const replacement = JSON.parse(await readFile(f.file, 'utf8'));
    const [submission] = replacement.submissions;
    submission.request.pr.number = 2;
    delete submission.request.sourceReviewRunId;
    delete submission.sourceReview;
    await writeFile(f.file, JSON.stringify(replacement));
    await f.service.reload();
  };
  await sweep(f.service);
  assert.match(f.store.submission(id, 'owner').error ?? '', /Source review is unavailable/);
  assert.equal(await sweep(f.service), 2);
  const admitted = f.store.submission(id, 'owner');
  assert.equal(admitted.error, undefined);
  assert.equal(f.store.intent(admitted.intentId!)?.pr.number, 2);
});

test('an ended request is recognised without looking up its intent', async (t) => {
  const f = await fixture(t);
  const { id } = await f.submit(1);
  await sweep(f.service);
  const { revision } = f.store.submission(id, 'owner');
  const cancelled = await f.store.cancelSubmission('owner', id, revision);
  assert(cancelled.intentId);
  const store = { committedIntent: () => assert.fail('looked up the intent') };
  assert.equal(submissionAwaitsStart(cancelled, store), false);
});

test('a reload that moves a request to another team does not end the sweep', async (t) => {
  const f = await fixture(t);
  const other = await f.store.saveTeam('owner', { ...f.team.config, name: 'Other' });
  const ids = [];
  for (const [index, teamId] of [f.team.id, other.id, other.id, f.team.id].entries()) {
    const { id } = await f.store.submit('owner', {
      teamId,
      pr: { host: 'github.com', repo, number: index + 1 },
      autoStart: false,
      idempotencyKey: `request-${index}`,
      source: { client: 'test' },
      review: { mode: 'cold' },
    });
    ids.push(id);
  }
  duringRead = async () => {
    duringRead = undefined;
    const replacement = JSON.parse(await readFile(f.file, 'utf8'));
    replacement.teams = replacement.teams.filter((team: { id: string }) => team.id !== other.id);
    for (const submission of replacement.submissions) submission.request.teamId = f.team.id;
    replacement.submissions[2].cancelledAt = new Date().toISOString();
    await writeFile(f.file, JSON.stringify(replacement));
    await f.service.reload();
  };
  assert.equal(await sweep(f.service), 6);
  const admitted = ids.map((id) => Boolean(f.store.submission(id, 'owner').intentId));
  assert.deepEqual(admitted, [true, true, false, true], 'the third was cancelled by the reload');
});

for (const order of ['scheduled first', 'requested first'])
  test(`a requested read alongside a scheduled one asks GitHub (${order})`, async (t) => {
    const f = await fixture(t);
    states.set(1, 'MERGED');
    const { id } = await f.submit(1);
    await sweep(f.service);
    outage = { status: 502, body: { message: 'Bad gateway' } };
    const scheduled = () => f.service.recheckSubmission('owner', id);
    const requested = () => f.service.refreshSubmission('owner', id);
    const errors: (string | undefined)[] = [];
    const both = async () => {
      const results =
        order === 'scheduled first'
          ? await Promise.all([scheduled(), requested()])
          : (await Promise.all([requested(), scheduled()])).reverse();
      errors.push(...results.map(({ error }) => error));
    };
    assert((await queriesDuring(both)) > 0);
    assert.match(errors[0] ?? '', /state equals/);
    assert.match(errors[1] ?? '', /502|Bad gateway/);
    outage = undefined;
    assert.equal(await sweep(f.service), 2, 'the outage put it back on the schedule');
    assert.equal(await sweep(f.service), 0);
  });
