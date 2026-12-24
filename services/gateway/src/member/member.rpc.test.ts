// @farmslot:serial — starts gateways on its own farm root, which it sets for the whole process.
// ADR-084 slice 3 over real gateway sockets, with a local GitHub that answers who may read what.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import test, { mock, type TestContext } from 'node:test';

import {
  Events,
  type GatewayAuthConnectResult,
  type HeldReviewRequest,
  type MemberPRListResult,
  type MemberReviewListResult,
  Methods,
  type PairingCreateResult,
  parsePersonSessionGrant,
  type PersonSessionGrant,
  type PRReviewHeldListResult,
  type PRStatus,
  type PRTeamConfig,
} from '@farmslot/protocol';

// The runner turns on module mocks only for a test file that names this import itself.
import '../runtime/mock-pty.test-support.js';

import {
  ALICE,
  BOB,
  CAROL,
  type Client,
  connect,
  DEVICE,
  farm,
  fixture,
  gitHubSignIn,
  signIn,
} from '../github-identity/rpc-fixture.test-support.js';

const { broadcastEvent, broadcastPrincipalEvent, hasConnectedViewers } =
  await import('../server.js');
const { startMemberNotices, checkMemberWorkspaces } = await import('./notices.js');
const { memberReaders } = await import('./readers.js');
const { resetPRListCacheForTests, servePRList, startPRListRefresher } =
  await import('../methods/pr/list-cache.js');
const { loadHeldRequests, openHeldRequests } = await import('../pr-rules/held-requests.js');
const { initPRMonitoring } = await import('../methods/pr-watch.js');
const { initPRRules } = await import('../methods/pr-rules.js');
const { noteReviewWorkspaceRetirement } = await import('../review-workspaces/storage-use.js');

const HEAD = 'a'.repeat(40);
const OPEN = 'acme/app';
const PRIVATE = 'acme/secret';

function row(repo: string, pr: number, author: string, more: Partial<PRStatus> = {}): PRStatus {
  const none = { passed: 0, failed: 0, pending: 0, skipped: 0, total: 0 };
  return {
    pr,
    repo,
    author,
    title: `${repo} title ${pr}`,
    summary: 'farm-only summary',
    headRef: `branch-${pr}`,
    headSha: HEAD,
    repositoryId: repo === OPEN ? 7001 : 7002,
    project: 'app',
    slot: 'farm-only-slot',
    session: 'farm-only-session',
    checks: [],
    checkSummary: none,
    allPassed: true,
    anyFailed: false,
    failedNames: [],
    botComments: [],
    actionableBotComments: [],
    prState: 'OPEN',
    merged: false,
    mergeable: 'MERGEABLE',
    mergeConflict: false,
    reviewDecision: '',
    recommendation: 'WORKING',
    ...more,
  };
}

const TEAM: PRTeamConfig = {
  name: 'App reviewers',
  account: { host: 'github.com', login: 'reader' },
  sources: [{ kind: 'repository', repo: OPEN }],
  predicate: { kind: 'compare', field: 'state', operator: 'equals', value: 'open' },
  repositories: [{ repo: OPEN, project: 'app', reviewProfile: 'standard', excludedLabels: [] }],
  githubTeams: [],
  notificationPrincipalIds: [],
};

/** Alice may read both repositories and Bob only the open one. Neither had an account before. */
async function members(t: TestContext) {
  const f = await fixture(t);
  f.github.repositories.set(PRIVATE, { id: 7002, readers: new Set([ALICE]) });
  const board = {
    rows: [row(OPEN, 1, 'alice-gh'), row(OPEN, 2, 'bob-gh'), row(PRIVATE, 3, 'alice-gh')],
    reads: 0,
  };
  for (const kept of ['.farm-cache', '.pr-review-requests.json'])
    rmSync(join(farm, kept), { recursive: true, force: true });
  resetPRListCacheForTests();
  loadHeldRequests();
  const fetch = async () => {
    board.reads += 1;
    return { prs: structuredClone(board.rows), truncated: false };
  };
  const stopRefresher = startPRListRefresher(fetch, {
    broadcast: broadcastEvent,
    hasClients: hasConnectedViewers,
    initialDelayMs: 60_000,
  });
  const stopNotices = startMemberNotices((event, owner) =>
    owner
      ? broadcastPrincipalEvent(owner.ownerId, event, {}, owner.ownerGeneration)
      : broadcastEvent(event, {}),
  );
  t.after(() => {
    stopNotices();
    stopRefresher();
  });
  const signInMember = async (userId: number) => {
    const { grant, code } = await gitHubSignIn(f, userId);
    assert.ok(grant, String(code));
    return { grant, client: await connect(f.gateway.http, grant.accessToken) };
  };
  /** What the collector does on its timer. */
  const collect = () => servePRList(fetch, { force: true, legacyInterest: false });
  return { ...f, board, collect, signInMember };
}

async function until<T>(read: () => Promise<T> | T, label: string): Promise<NonNullable<T>> {
  const deadline = Date.now() + 4000;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function signal() {
  let send = () => {};
  const sent = new Promise<void>((resolve) => {
    send = resolve;
  });
  return { sent, send };
}

const board = async (client: Client) =>
  (await client.call(Methods.MEMBER_PR_LIST, {})).payload as MemberPRListResult;
const numbers = ({ prs }: MemberPRListResult) => prs.map(({ pr }) => pr);
const settled = (client: Client) =>
  until(async () => {
    const list = await board(client);
    return list.access === 'ready' ? list : null;
  }, 'GitHub said what this member may read');
const notices = (client: Client) =>
  client.pushed.filter((frame) => frame.includes(Events.MEMBER_WORKSPACE_UPDATED)).length;

test('a first sign-in makes a member, who gets no farm method', async (t) => {
  const f = await members(t);
  const { client, grant } = await f.signInMember(ALICE);
  assert.equal(grant.session.principalId, `gh-${ALICE}`);
  const connected = client.auth.payload as GatewayAuthConnectResult;
  assert.equal(connected.capabilities.workspaceAccess, 'member');
  assert.deepEqual(connected.principal?.roles, [
    { role: 'member', scope: { kind: 'global' }, source: 'github' },
  ]);
  for (const method of [
    Methods.PR_LIST,
    Methods.RUN_CREATE,
    Methods.NODES_LIST,
    Methods.BACKLOG_LIST,
    Methods.PR_RULES_LIST,
    Methods.PR_REVIEW_REQUEST,
    Methods.PR_REVIEW_HELD_LIST,
    Methods.PR_REVIEW_HELD_ACCEPT,
    Methods.PAIRING_CREATE,
    Methods.PRINCIPAL_LIST,
  ])
    assert.equal((await client.call(method, {})).code, 'AUTH_FORBIDDEN', method);
  assert.deepEqual((await client.call(Methods.MEMBER_NODE_LIST, {})).payload, { nodes: [] });

  f.github.setMembership(ALICE, 'none');
  await f.gateway.runtime.github.checkUser(ALICE);
  await client.closed;
  f.clock.now += 1000;
  f.github.setMembership(ALICE, 'active');
  const back = await f.signInMember(ALICE);
  assert.equal(back.grant.session.principalId, `gh-${ALICE}`, 'the same person after a pause');
  assert.equal(f.gateway.runtime.store.findPrincipal(`gh-${ALICE}`)?.generation ?? 0, 0);
});

test('with no administrator connected, a member still wakes and follows the board', async (t) => {
  const f = await members(t);
  const { client } = await f.signInMember(ALICE);
  await until(() => f.board.reads > 0, 'the member alone woke the collector');
  assert.deepEqual(numbers(await settled(client)), [1, 2, 3]);
  await until(() => notices(client) > 0, 'told that the board arrived');

  const seen = notices(client);
  f.board.rows.push(row(OPEN, 4, 'carol-gh'));
  await f.collect();
  await until(() => notices(client) > seen, 'told that the board changed');
  assert.deepEqual(numbers(await board(client)), [1, 2, 3, 4]);
});

test('a private repository reaches neither a read nor a push of a member without access', async (t) => {
  const f = await members(t);
  const alice = await f.signInMember(ALICE);
  const bob = await f.signInMember(BOB);
  assert.deepEqual(numbers(await settled(alice.client)), [1, 2, 3]);
  const list = await settled(bob.client);
  assert.deepEqual(numbers(list), [1, 2]);
  assert.deepEqual(
    list.prs.map(({ mine }) => mine),
    [false, true],
  );
  assert.doesNotMatch(JSON.stringify(await board(alice.client)), /farm-only/u);

  await checkMemberWorkspaces();
  const seen = { alice: notices(alice.client), bob: notices(bob.client) };
  f.board.rows.push(row(PRIVATE, 9, 'alice-gh'));
  await f.collect();
  await until(() => notices(alice.client) > seen.alice, 'the reader hears about it');
  await checkMemberWorkspaces();
  assert.deepEqual(numbers(await board(bob.client)), [1, 2]);
  assert.equal(notices(bob.client), seen.bob, 'not even that something changed');
  assert.doesNotMatch(bob.client.pushed.join('\n'), /acme|title|pr\.list/u);
  const refused = await bob.client.call(Methods.PR_REVIEW_HOLD, { repo: PRIVATE, pr: 9 });
  const missing = await bob.client.call(Methods.PR_REVIEW_HOLD, { repo: PRIVATE, pr: 999 });
  assert.equal(refused.code, 'NOT_FOUND');
  assert.deepEqual([refused.code, refused.message], [missing.code, missing.message]);
});

test('access lasts 15 minutes without an answer and ends at once with a no', async (t) => {
  const f = await members(t);
  const { client } = await f.signInMember(ALICE);
  await settled(client);
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.after(() => mock.timers.reset());
  f.github.permissionsDown = true;
  mock.timers.tick(14 * 60_000);
  await checkMemberWorkspaces();
  assert.deepEqual(numbers(await board(client)), [1, 2, 3], 'an outage alone hides nothing yet');
  mock.timers.tick(61_000);
  await checkMemberWorkspaces();
  assert.deepEqual(numbers(await board(client)), [], 'an old answer is no answer');
  f.github.permissionsDown = false;
  f.github.repositories.set(PRIVATE, { id: 7002, readers: new Set() });
  const seen = notices(client);
  mock.timers.tick(61_000);
  await checkMemberWorkspaces();
  assert.deepEqual(numbers(await board(client)), [1, 2]);
  await until(() => notices(client) > seen, 'told that the board came back');
});

test('a reused repository name does not show the rows of the repository that had it', async (t) => {
  const f = await members(t);
  f.github.repositories.set(PRIVATE, { id: 9003 });
  const { client } = await f.signInMember(BOB);
  // Bob may read the new acme/secret; the board still holds a row of the old one.
  assert.deepEqual(numbers(await settled(client)), [1, 2]);
  f.board.rows[2] = { ...f.board.rows[2], repositoryId: 9003 };
  await f.collect();
  assert.deepEqual(numbers(await board(client)), [1, 2, 3]);
  // The name moves again while a mapping and answers for it are already held.
  f.github.repositories.set(PRIVATE, { id: 9004 });
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.after(() => mock.timers.reset());
  mock.timers.tick(61_000);
  const { client: carol } = await f.signInMember(CAROL);
  await settled(carol);
  await checkMemberWorkspaces();
  assert.deepEqual(
    numbers(await board(carol)),
    [1, 2],
    'an answer about 9004 is not one about 9003',
  );
  f.board.rows[0] = { ...f.board.rows[0], repositoryId: undefined };
  await f.collect();
  assert.deepEqual(numbers(await board(client)), [2], 'an unidentified row is nobody’s');
});

test('coming back within minutes asks GitHub nothing again', async (t) => {
  const f = await members(t);
  const alice = await f.signInMember(ALICE);
  const bob = await f.signInMember(BOB);
  await settled(alice.client);
  await settled(bob.client);
  const permissions = () =>
    f.github.requests.filter((request) => request.includes('/collaborators/')).length;
  const asked = permissions();
  bob.client.ws.close();
  await until(() => memberReaders().length === 1, 'Bob is gone');
  await checkMemberWorkspaces();
  const again = await connect(f.gateway.http, bob.grant.accessToken);
  await checkMemberWorkspaces();
  assert.deepEqual(numbers(await settled(again)), [1, 2]);
  assert.equal(permissions(), asked);
});

test('a request outlives its PR on the board', async (t) => {
  const f = await members(t);
  const { client } = await f.signInMember(ALICE);
  await settled(client);
  await client.call(Methods.PR_REVIEW_HOLD, { repo: PRIVATE, pr: 3 });
  f.board.rows.pop();
  await f.collect();
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.after(() => mock.timers.reset());
  for (let minute = 0; minute < 20; minute += 5) {
    mock.timers.tick(5 * 60_000);
    await checkMemberWorkspaces();
  }
  const { payload } = await client.call(Methods.MEMBER_REVIEW_LIST, {});
  assert.deepEqual(
    (payload as MemberReviewListResult).requests.map(({ pr }) => pr),
    [3],
  );
});

test('a connection that closes while it signs in is not counted as a reader', async (t) => {
  const f = await members(t);
  const { client, grant } = await f.signInMember(ALICE);
  client.ws.close();
  await until(() => memberReaders().length === 0, 'Alice is gone');
  const { resolver } = f.gateway.runtime;
  const resolveSecret = resolver.resolveSecret.bind(resolver);
  const checking = signal();
  const closed = signal();
  t.mock.method(resolver, 'resolveSecret', async (...args: Parameters<typeof resolveSecret>) => {
    checking.send();
    await closed.sent;
    return resolveSecret(...args);
  });
  const late = await connect(f.gateway.http);
  void late.call(Methods.AUTH_CONNECT, { clientKind: 'ui', token: grant.accessToken });
  await checking.sent;
  late.ws.close();
  await late.closed;
  // The gateway's side of the close follows the client's; its cleanup has to run before the answer.
  await new Promise((resolve) => setTimeout(resolve, 50));
  closed.send();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(memberReaders().length, 0);
});

test('a member pairs their own devices and nobody else', async (t) => {
  const f = await members(t);
  const { client } = await f.signInMember(ALICE);
  const gatewayUrl = f.gateway.http.replace('http', 'ws');
  for (const extra of [
    { authority: { kind: 'existing-principal', principalId: f.people.breakGlass.id } },
    { authority: { kind: 'existing-principal', principalId: `gh-${ALICE}` } },
    { principalId: f.people.breakGlass.id },
  ])
    assert.equal(
      (await client.call(Methods.PAIRING_CREATE_SELF, { gatewayUrl, ...extra })).code,
      'INVALID_PARAMS',
    );
  const paired = (await client.call(Methods.PAIRING_CREATE_SELF, { gatewayUrl }))
    .payload as PairingCreateResult;
  const device = await connect(f.gateway.http);
  const exchanged = await device.call(Methods.AUTH_SESSION_EXCHANGE, {
    code: paired.code,
    ...DEVICE,
  });
  assert.equal(
    parsePersonSessionGrant(exchanged.payload)?.session.principalId,
    `gh-${ALICE}`,
    String(exchanged.message),
  );
});

test('a request stays held until a team owner accepts the commit they saw', async (t) => {
  const f = await members(t);
  const auth = f.gateway.runtime;
  const monitors = await initPRMonitoring(auth, broadcastPrincipalEvent, false);
  const rules = await initPRRules(auth, broadcastPrincipalEvent, false, monitors);
  // An accepted review reads GitHub through gh. This one has no login, so nothing leaves the test.
  const bin = join(farm, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = [bin, path].join(delimiter);
  t.after(() => {
    process.env.PATH = path;
    rules.stop();
    monitors.stop();
  });
  const owner = f.people.breakGlass;
  const team = await rules.store.saveTeam(owner.id, TEAM);
  const submissions = () => rules.store.snapshot().submissions ?? [];
  const { client: bob } = await f.signInMember(BOB);
  await settled(bob);

  const hold = (more: Record<string, unknown> = {}) =>
    bob.call(Methods.PR_REVIEW_HOLD, { repo: OPEN, pr: 1, note: 'Look at the parser', ...more });
  const forged = { principalId: owner.id, generation: 0, login: 'root' };
  assert.equal((await hold({ requestedBy: forged })).code, 'INVALID_PARAMS');
  assert.equal((await hold({ ownerId: owner.id })).code, 'INVALID_PARAMS');
  assert.equal(existsSync(join(farm, '.pr-review-requests.json')), false);
  assert.equal((await hold()).code, undefined);
  assert.equal((await hold({ note: 'again' })).code, undefined);
  const own = (await bob.call(Methods.MEMBER_REVIEW_LIST, {})).payload as MemberReviewListResult;
  assert.deepEqual(
    own.requests.map(({ pr, status, note }) => ({ pr, status, note })),
    [{ pr: 1, status: 'open', note: 'Look at the parser' }],
  );
  assert.deepEqual(submissions(), [], 'nothing reached the rule engine');
  assert.deepEqual(rules.store.snapshot().intents, []);

  const session: PersonSessionGrant = await signIn(f.gateway.http, {
    credential: owner.credential,
  });
  const admin = await connect(f.gateway.http, session.accessToken);
  const direct = await admin.call(Methods.PR_REVIEW_REQUEST, {
    request: {
      teamId: team.id,
      pr: { host: 'github.com', repo: OPEN, number: 1 },
      idempotencyKey: 'forged',
      autoStart: true,
      source: { client: 'test' },
      requestedBy: forged,
    },
  });
  assert.match(String(direct.message), /Unsupported property: requestedBy/u);
  const held = async (): Promise<HeldReviewRequest> => {
    const { payload } = await admin.call(Methods.PR_REVIEW_HELD_LIST, {});
    return (payload as PRReviewHeldListResult).requests[0];
  };
  const updates = () =>
    admin.pushed.filter((frame) => frame.includes(Events.PR_REVIEW_HELD_UPDATED)).length;
  const before = updates();
  await f.collect();
  await until(() => updates() > before, 'the owner hears that the board changed');
  const waiting = await held();
  assert.deepEqual(waiting.requestedBy, {
    principalId: `gh-${BOB}`,
    generation: 0,
    login: 'bob-gh',
  });
  assert.deepEqual(waiting.teams, [{ id: team.id, name: TEAM.name, revision: 1 }]);
  const accept = (more: Record<string, unknown> = {}) =>
    admin.call(Methods.PR_REVIEW_HELD_ACCEPT, {
      id: waiting.id,
      teamId: team.id,
      teamRevision: 1,
      headSha: HEAD,
      includeNote: false,
      ...more,
    });
  assert.equal((await accept({ requestedBy: forged })).code, 'INVALID_PARAMS');
  assert.equal((await accept({ teamRevision: 2 })).code, 'REVIEW_REQUEST_CHANGED');
  assert.equal((await accept({ headSha: 'b'.repeat(40) })).code, 'REVIEW_REQUEST_CHANGED');
  assert.deepEqual(submissions(), [], 'a refused acceptance files nothing');

  const file = join(farm, '.pr-review-requests.json');
  const unanswered = readFileSync(file, 'utf8');
  assert.equal((await accept()).code, undefined);
  const [submission] = submissions();
  assert.equal(submission.ownerId, owner.id, 'the owner answers for the review');
  // The first refresh runs behind the answer and writes the rules file; it must not outlive this test.
  await rules.refreshSubmission(owner.id, submission.id);
  assert.deepEqual(submission.accepted, {
    requestId: waiting.id,
    requestedBy: waiting.requestedBy,
    headSha: HEAD,
    teamRevision: 1,
  });
  assert.equal((await accept()).code, 'NOT_FOUND', 'one acceptance per request');
  assert.equal(submissions().length, 1);
  assert.deepEqual(
    (await board(bob)).prs.map(({ pr, mine }) => ({ pr, mine })),
    [
      { pr: 1, mine: true },
      { pr: 2, mine: true },
    ],
  );
  const stored = readFileSync(file, 'utf8');
  assert.match(stored, /"status":"accepted"/u);

  // The gateway stopped after it filed the review and before it marked the request.
  writeFileSync(file, unanswered);
  loadHeldRequests();
  assert.equal(openHeldRequests().length, 1);
  assert.equal((await accept()).code, 'NOT_FOUND', 'its review already exists');
  assert.equal(submissions().length, 1);
});

test('request limits hold, and a refused one leaves nothing behind', async (t) => {
  const f = await members(t);
  f.board.rows = Array.from({ length: 12 }, (_, index) => row(OPEN, index + 1, 'alice-gh'));
  const { client } = await f.signInMember(CAROL);
  await settled(client);
  const asked = f.github.requests.length;
  const codes: unknown[] = [];
  for (let pr = 1; pr <= 11; pr += 1)
    codes.push((await client.call(Methods.PR_REVIEW_HOLD, { repo: OPEN, pr })).code);
  assert.deepEqual(codes, [...Array.from({ length: 10 }, () => undefined), 'REQUEST_LIMIT']);
  assert.equal(f.github.requests.length, asked, 'no request reached GitHub');
  const { payload } = await client.call(Methods.MEMBER_REVIEW_LIST, {});
  assert.equal((payload as MemberReviewListResult).requests.length, 10);
});

test('the gateway starts with a request waiting while a review workspace is cleaned up', async (t) => {
  const f = await members(t);
  const createdAt = new Date().toISOString();
  const pr = { host: 'github.com', repo: OPEN, number: 7 };
  const rulesFile = join(farm, '.pr-rules.json');
  const intent = { id: 'old', pr, headSha: HEAD, reviewProfile: 'standard', status: 'queued' };
  writeFileSync(
    rulesFile,
    JSON.stringify({
      version: 1,
      teams: [],
      rules: [],
      intents: [{ ...intent, contributions: [], createdAt, updatedAt: createdAt }],
    }),
  );
  const { client } = await f.signInMember(ALICE);
  await settled(client);
  await client.call(Methods.PR_REVIEW_HOLD, { repo: OPEN, pr: 1 });
  const retiring = {
    id: 'retiring',
    ticketOrPr: `${OPEN}#7`,
    reviewWorkspace: {
      workspaceId: 'workspace',
      machine: 'node',
      executionNodeId: 'node',
      checkoutPath: '/owned/source',
      taskPath: '/owned/task',
      artifactPath: '/owned/task/artifacts',
      retirement: { id: 'retirement', startedAt: createdAt, pr },
    },
  };
  noteReviewWorkspaceRetirement(retiring);
  const auth = f.gateway.runtime;
  const monitors = await initPRMonitoring(auth, broadcastPrincipalEvent, false);
  const rules = await initPRRules(auth, broadcastPrincipalEvent, false, monitors);
  t.after(() => {
    rules.stop();
    monitors.stop();
    rmSync(rulesFile, { force: true });
  });
  assert.throws(() => rules.store.snapshot(), /cleanup/u);
  assert.equal(openHeldRequests().length, 1);
  noteReviewWorkspaceRetirement(
    { ...retiring, reviewWorkspace: { ...retiring.reviewWorkspace, cleanedAt: createdAt } },
    true,
  );
});
