import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildLivePlanSections,
  type LivePlanInput,
  type LivePlanMonitor,
  type LivePlanRun,
  type LivePlanSession,
  withLivePlanChatCards,
} from '../src/client-cache/live-plan-panel.js';
import type { PRMonitorCheck, PRMonitorObservation } from '../src/contracts/pr-monitoring.js';
import type { WorkGraphCard, WorkGraphProjection } from '../src/contracts/work-graph.js';

const START = Date.parse('2026-12-25T00:00:00.000Z');
const TODAY = '2026-12-25T09:00:00.000Z';
const YESTERDAY = '2026-12-24T09:00:00.000Z';

const checks = (...statuses: PRMonitorCheck['status'][]): PRMonitorCheck[] =>
  statuses.map((status, index) => ({ key: `${index}`, name: `check ${index}`, status, url: '' }));

function monitor(
  number: number,
  observation: Partial<PRMonitorObservation> = {},
  extra: Partial<LivePlanMonitor> = {},
): LivePlanMonitor {
  return {
    config: {
      pr: { host: 'github.com', repo: 'acme/app', number },
      account: { host: 'github.com', login: 'dev' },
      project: 'app-farm',
      policy: { mode: 'notify-only' },
      pollIntervalMs: 60_000,
      watchedChecks: [],
      automaticAttemptLimit: 1,
      cooldownMs: 0,
    },
    lifecycle: observation.state && observation.state !== 'open' ? 'finished' : 'active',
    originatingRunIds: [],
    observation: {
      checkedAt: TODAY,
      headSha: 'a'.repeat(40),
      title: `Change ${number}`,
      author: 'dev',
      state: 'open',
      draft: false,
      mergeability: 'mergeable',
      reviewDecision: 'unknown',
      signals: [],
      ...observation,
    },
    ...extra,
  };
}

function lane(
  id: string,
  state: LivePlanSession['state'],
  prs: number[] = [],
  extra: Partial<LivePlanSession> = {},
): LivePlanSession {
  return {
    id,
    executionNodeId: 'local',
    name: id,
    state,
    workLinks: {
      repo: 'acme/app',
      prs: prs.map((number) => ({
        host: 'github.com',
        repo: 'acme/app',
        number,
        url: `https://github.com/acme/app/pull/${number}`,
        role: 'created',
        source: 'auto',
        attachedAt: YESTERDAY,
      })),
      tickets: [],
      runIds: [],
      dropIds: [],
    },
    ...extra,
  };
}

const build = (input: Partial<LivePlanInput>) =>
  buildLivePlanSections({
    sessions: [],
    runs: [],
    startOfDayMs: START,
    nowMs: Date.parse(TODAY),
    ...input,
  });

test('In Flight rows carry CI counts, review state, repo group and jumps', () => {
  const other = lane('docs', 'running', [], {
    workLinks: { ...lane('x', 'idle').workLinks!, repo: 'acme/docs' },
  });
  const linked = lane('api', 'idle', [7]);
  linked.workLinks!.runIds.push('r1');
  const { inFlight } = build({
    sessions: [lane('ui', 'running', [5]), other, linked],
    runs: [
      {
        id: 'r1',
        status: 'reviewing',
        ticketOrPr: 'T-1',
        project: 'app-farm',
        reviewRoundAdmissions: ['a', 'b'],
        reviewRoundSettlements: {
          a: { kind: 'verdict', reason: '', at: YESTERDAY },
          b: { kind: 'pending', reason: '', at: TODAY },
        },
      },
    ],
    monitors: [
      monitor(5, { checks: checks('passed', 'passed', 'failed', 'pending', 'skipped') }),
      monitor(7, { reviewDecision: 'approved', checks: checks('passed') }),
    ],
  });
  assert.deepEqual(
    inFlight.map((row) => [row.group, row.key, row.detail, row.links?.map((link) => link.label)]),
    [
      ['acme/app', 'session:local/ui', 'Working · #5 CI 2/4, 1 failed, 1 pending', ['PR #5']],
      ['acme/app', 'pr:acme/app#7', 'CI 1/1 · approved · from api (chat idle)', ['Chat']],
      ['acme/app', 'run:r1', 'app-farm · review round 2/5', ['Chat']],
      ['acme/docs', 'session:local/docs', 'Working', undefined],
    ],
  );
});

test('an idle child lane keeps a row, after the rows that move, and the Lead gets none', () => {
  const under = (id: string, prs: number[], work?: Partial<LivePlanSession['observableWork']>) =>
    lane(id, 'idle', prs, {
      hierarchy: { parentSessionId: 'lead' },
      lastTurnEndedAt: '2026-12-25T08:18:00.000Z',
      ...(work
        ? {
            observableWork: {
              ...{ id: 'f'.repeat(32), title: 'Unit', state: 'running', verifiedPass: false },
              ...{ updatedAt: 1, ...work },
            },
          }
        : {}),
    });
  const steps = { done: 3, total: 7, currentStep: 'Fix tests' };
  const input = {
    sessions: [
      lane('lead', 'idle', [], { hierarchy: { parentSessionId: 'elsewhere' } }),
      under('plain', []),
      under('finished', [], { state: 'done', done: 7, total: 7 }),
      under('silent', [], steps),
      under('opened', [8], steps),
      { ...under('gone', []), state: 'closed' as const },
      lane('busy', 'running', [], { hierarchy: { parentSessionId: 'lead' } }),
    ],
  };
  const { inFlight } = build(input);
  assert.deepEqual(
    inFlight.map((row) => [row.key, row.detail, row.badge]),
    [
      ['pr:acme/app#8', 'from opened (chat idle 42m · 3/7 Fix tests)', 'linked'],
      ['session:local/busy', 'Working', 'running'],
      ['session:local/silent', '3/7 Fix tests', 'idle 42m'],
      ['session:local/plain', undefined, 'idle 42m'],
      ['session:local/finished', 'Done · 7/7 Unit', 'idle 42m'],
    ],
  );
  const tight = build({ ...input, limit: 2 });
  assert.deepEqual(
    [tight.inFlight.map((row) => row.key), tight.hidden.inFlight],
    [['pr:acme/app#8', 'session:local/busy'], 3],
    'idle rows never push out work that moves, and are counted',
  );
});

test('a run that records only its PR number finds the monitor through its project', () => {
  const run = { ticketOrPr: 'T-1', project: 'app-farm', workGraphId: 'g' };
  const { inFlight, needsYourCall } = build({
    sessions: [],
    graph: graphOf([], []),
    runs: [
      { ...run, id: 'r1', status: 'reviewing', prNumber: 5 },
      { ...run, id: 'r2', status: 'human-gating', prNumber: 6 },
    ],
    monitors: [monitor(5, { checks: checks('passed') })],
  });
  assert.equal(inFlight[0]?.detail, 'app-farm · CI 1/1');
  assert.equal(inFlight[0]?.group, 'acme/app');
  assert.deepEqual(needsYourCall[0]?.links?.[0]?.target, {
    kind: 'pr',
    url: 'https://github.com/acme/app/pull/6',
    number: 6,
  });
  assert.equal(needsYourCall[0]?.group, undefined, 'only In Flight is grouped');
});

test("an idle chat's PR is listed once when its linked run shows it, and stays when that run failed", () => {
  const api = lane('api', 'idle', [7]);
  api.workLinks!.runIds.push('r1');
  const keys = (status: LivePlanRun['status']) =>
    build({
      sessions: [api],
      runs: [{ id: 'r1', status, ticketOrPr: 'T-1', project: 'app-farm', prNumber: 7 }],
      monitors: [monitor(7)],
    }).inFlight.map((row) => [row.key, row.links?.map((link) => link.label)]);
  assert.deepEqual(keys('reviewing'), [['run:r1', ['PR #7', 'Chat']]]);
  assert.deepEqual(keys('done'), [['run:r1', ['PR #7', 'Chat']]]);
  assert.deepEqual(keys('failed'), [['pr:acme/app#7', ['Chat']]]);
});

test('Needs Your Call lists only open decisions, a lane question and a stopped repair', () => {
  const graphCard = (
    id: string,
    kind: 'confirm' | 'visual',
    extra: Partial<WorkGraphCard> = {},
  ): WorkGraphCard => ({
    id,
    graphId: 'g',
    revision: 1,
    card:
      kind === 'confirm'
        ? { kind, version: 1, title: 'Ship it?' }
        : { kind, version: 1, title: 'Map', html: '<p>x</p>', annotatable: true },
    slotOrder: 0,
    pinned: true,
    updatedAt: TODAY,
    receiptStatus: 'open',
    ...extra,
  });
  const chatCard = { kindLabel: 'Choice', title: 'Pick', summary: 'A or B' };
  const sections = build({
    graph: graphOf([], []),
    sessions: [
      lane('asks', 'running', [5], {
        observableWork: {
          id: 'f'.repeat(32),
          title: 'Unit',
          state: 'blocked',
          verifiedPass: false,
          updatedAt: 1,
          ask: { text: 'Which port?' },
        },
      }),
      lane('asks-idle', 'idle', [], {
        lastTurnEndedAt: '2026-12-25T08:55:00.000Z',
        observableWork: {
          ...{ id: 'e'.repeat(32), title: 'Unit', state: 'blocked', verifiedPass: false },
          ...{ updatedAt: 1, done: 1, total: 3, currentStep: 'Write', ask: { text: 'Which?' } },
        },
      }),
      lane('submitting', 'waiting', [], { queuedCount: 1 }),
      lane('queued-idle', 'idle', [], { queuedCount: 2 }),
      lane('real-approval', 'waiting', [], { pendingRequestSince: TODAY }),
    ],
    graphCards: [
      graphCard('k1', 'confirm'),
      graphCard('k2', 'confirm', { receiptStatus: 'past' }),
      graphCard('k3', 'confirm', { pendingCommand: { commandId: 'x', summary: 'Yes' } }),
      graphCard('k4', 'visual'),
      graphCard('k5', 'confirm', { pinned: false }),
    ],
    monitors: [
      monitor(
        5,
        {},
        {
          repairs: [
            {
              id: 'rep',
              mode: 'automatic',
              state: 'blocked',
              project: 'app-farm',
              execution: { slotPolicy: { kind: 'pool', allowedSlots: ['app-1'] }, models: [] },
              headSha: 'a',
              incidentIds: [],
              createdAt: TODAY,
              waitingReason: 'Attempt limit reached',
            },
          ],
        },
      ),
    ],
  });
  const { needsYourCall, inFlight } = withLivePlanChatCards(sections, [
    { ...chatCard, cardKey: 'c1', decisionState: 'open' },
    { ...chatCard, cardKey: 'c2', decisionState: 'handled' },
    { ...chatCard, cardKey: 'c3', decisionState: 'superseded' },
  ]);
  assert.deepEqual(
    needsYourCall.map((row) => [row.key, row.detail]),
    [
      ['card:c1', 'A or B'],
      ['plan-card:g/k1', 'Pinned to Plan'],
      ['session:local/asks', 'Which port?'],
      ['session:local/asks-idle', 'Which? · 1/3 Write'],
      ['session:local/real-approval', 'Waiting on your answer'],
      ['repair:github.com/acme/app#5', 'Attempt limit reached'],
    ],
  );
  const idle = needsYourCall.find(({ key }) => key === 'session:local/asks-idle');
  assert.equal(idle?.badge, 'idle 5m');
  assert.deepEqual(
    inFlight.map((row) => [row.key, row.badge, row.detail]),
    [
      ['session:local/submitting', 'running', 'Working'],
      ['session:local/queued-idle', 'queued', 'Queued'],
    ],
  );
});

test('Shipped Today counts each merge once, plus lanes closed today, and leaves In Flight', () => {
  const run = (id: string, prNumber: number, mergedAt?: string): LivePlanRun => ({
    id,
    status: 'done',
    ticketOrPr: id,
    prNumber,
    ...(mergedAt ? { mergedAt } : {}),
  });
  const owner = lane('owner', 'closed', [1, 2, 3], { closedAt: TODAY });
  owner.workLinks!.runIds.push('r1', 'r4');
  const { shippedToday, inFlight } = build({
    sessions: [owner, lane('old', 'closed', [], { closedAt: YESTERDAY })],
    runs: [run('r1', 1, TODAY), run('r4', 4, YESTERDAY)],
    monitors: [
      monitor(1, { state: 'merged' }, { originatingRunIds: ['r1'] }),
      monitor(2, { state: 'merged' }),
      monitor(3, { state: 'closed' }),
      monitor(4, { state: 'merged' }, { originatingRunIds: ['r4'] }),
      monitor(99, { state: 'merged' }),
    ],
  });
  assert.deepEqual(
    shippedToday.recent.map((row) => row.key),
    ['run:r1', 'pr:acme/app#2', 'session:local/owner'],
  );
  assert.equal(shippedToday.summary, '2 PRs merged · 1 session closed');
  assert.deepEqual(inFlight, []);
});

function graphOf(
  nodes: Array<Pick<WorkGraphProjection['nodes'][number], 'id' | 'status'> & { runId?: string }>,
  edges: Array<[from: string, to: string, kind: 'merged' | 'family-done']>,
): WorkGraphProjection {
  const at = TODAY;
  return {
    graph: {
      id: 'g',
      version: 1,
      project: 'app-farm',
      title: 'Plan',
      source: { kind: 'manual' },
      status: 'active',
      defaultFailurePolicy: 'isolate',
      scheduler: {},
      createdAt: at,
      updatedAt: at,
    },
    nodes: nodes.map(({ runId, ...node }) => ({
      ...node,
      graphId: 'g',
      kind: 'backlog',
      backlogItemId: `b-${node.id}`,
      ...(runId ? { latestRunId: runId } : {}),
      waitingOn: [],
      updatedAt: at,
    })),
    edges: edges.map(([fromNodeId, toNodeId, kind], index) => ({
      id: `e${index}`,
      graphId: 'g',
      fromNodeId,
      toNodeId,
      condition: { kind },
      required: true,
      status: 'pending',
      unlock: { kind: 'enqueue' },
    })),
    gates: [],
    ledger: [],
  };
}

test('Up Next names the PR whose merge unblocks a node, what it unblocks, and what is ready first', () => {
  const { upNext, inFlight, hidden } = build({
    graph: graphOf(
      [
        { id: 'later', status: 'planned' },
        { id: 'a', status: 'running', runId: 'r1' },
        { id: 'b', status: 'waiting' },
        { id: 'c', status: 'waiting' },
        { id: 'free', status: 'ready' },
      ],
      [
        ['a', 'b', 'merged'],
        ['b', 'c', 'family-done'],
      ],
    ),
    runs: [{ id: 'r1', status: 'ci-watching', ticketOrPr: 'T-1', workGraphId: 'g', prNumber: 5 }],
    monitors: [monitor(5, {}, { originatingRunIds: ['r1'] })],
    backlog: ['later', 'a', 'b', 'c', 'free'].map((id) => ({ id: `b-${id}`, title: `Task ${id}` })),
    limit: 3,
  });
  assert.deepEqual(
    upNext.map((row) => [row.label, row.detail, row.links?.map((link) => link.label)]),
    [
      ['Task free', 'Ready to start', undefined],
      ['Task b', 'Waits on PR #5 to merge · unblocks Task c', ['PR #5']],
      ['Task c', 'Waits on Task b', undefined],
    ],
  );
  assert.equal(hidden.upNext, 1);
  assert.deepEqual(
    inFlight.map((row) => row.key),
    ['run:r1'],
  );
});

test('a manual gate still asks while its run is in flight', () => {
  const graph = graphOf([{ id: 'a', status: 'running', runId: 'r1' }], []);
  graph.nodes[0]!.waitingOn.push({ kind: 'manual-gate', detail: 'Approve rollout' });
  const { needsYourCall } = build({
    graph,
    runs: [{ id: 'r1', status: 'monitoring', ticketOrPr: 'T-1', workGraphId: 'g' }],
  });
  assert.deepEqual(
    needsYourCall.map((row) => [row.key, row.detail]),
    [['node:a', 'Approve rollout']],
  );
});

test('a run held on a shared resource says so on its own row', () => {
  const graph = graphOf([{ id: 'a', status: 'waiting', runId: 'r1' }], []);
  graph.nodes[0]!.waitingOn.push({ kind: 'resource', detail: 'Waiting on capture-helper' });
  const { inFlight, upNext } = build({
    graph,
    runs: [{ id: 'r1', status: 'monitoring', ticketOrPr: 'T-1', workGraphId: 'g' }],
  });
  assert.deepEqual(
    inFlight.map((row) => [row.key, row.detail]),
    [['run:r1', 'Waiting on capture-helper']],
  );
  assert.deepEqual(upNext, []);
});

test('a completion edge does not hold back a start', () => {
  const graph = graphOf(
    [
      { id: 'a', status: 'running' },
      { id: 'b', status: 'ready' },
    ],
    [['a', 'b', 'merged']],
  );
  graph.edges[0]!.blocks = 'completion';
  assert.deepEqual(
    build({ graph }).upNext.map((row) => row.detail),
    ['Ready to start'],
  );
});

test('a run that published twice follows its latest PR', () => {
  const pr = (number: number) => ({ host: 'github.com', repo: 'acme/app', number });
  const run: LivePlanRun = {
    id: 'r1',
    status: 'done',
    ticketOrPr: 'T-1',
    workGraphId: 'g',
    prNumber: 6,
    prPublications: [5, 6].map((number) => ({ pr: pr(number), publishedAt: TODAY })),
  };
  const origin = { originatingRunIds: ['r1'] };
  const input = {
    graph: graphOf([], []),
    monitors: [monitor(6, {}, origin), monitor(5, { state: 'merged' }, origin)],
  };
  const latest = [['run:r1', 6]];
  const jumps = (runs: LivePlanRun[]) =>
    build({ ...input, runs }).inFlight.map(({ key, links }) => {
      const target = links?.[0]?.target;
      return [key, target?.kind === 'pr' ? target.number : undefined];
    });
  assert.deepEqual(jumps([run]), latest);
  assert.deepEqual(jumps([{ ...run, status: 'ci-watching', prNumber: undefined }]), latest);
  assert.deepEqual(jumps([{ ...run, prPublications: undefined }]), latest);
  // Same number in another repo, not monitored: the old monitor must not lend its identity.
  const moved = [{ pr: { ...pr(5), repo: 'acme/new' }, publishedAt: TODAY }];
  const { inFlight } = build({ ...input, runs: [{ ...run, prNumber: 5, prPublications: moved }] });
  assert.equal(inFlight[0]?.group, 'acme/new');
});

test('a pending maintenance round does not advance the review round of a dev run', () => {
  const settled = { kind: 'verdict', reason: '', at: YESTERDAY } as const;
  const { inFlight } = build({
    graph: graphOf([], []),
    runs: [
      {
        id: 'r1',
        status: 'reviewing',
        ticketOrPr: 'T-1',
        workGraphId: 'g',
        reviewRoundAdmissions: ['a', 'b'],
        reviewRoundOwners: { b: 'maintenance' },
        reviewRoundSettlements: { a: settled, b: { ...settled, kind: 'pending' } },
      },
    ],
  });
  assert.equal(inFlight[0]?.detail, 'review round 1/5');
});

test('finished work still names the merge it waits on', () => {
  const graph = graphOf(
    [
      { id: 'a', status: 'running', runId: 'r1' },
      { id: 'b', status: 'waiting', runId: 'r2' },
    ],
    [['a', 'b', 'merged']],
  );
  graph.edges[0]!.blocks = 'completion';
  graph.nodes[1]!.waitingOn.push({
    kind: 'upstream',
    edgeId: 'e0',
    upstreamNodeId: 'a',
    detail: 'Waiting on upstream node a',
  });
  const run = { project: 'app-farm', workGraphId: 'g' };
  const { inFlight } = build({
    graph,
    runs: [
      { ...run, id: 'r1', status: 'reviewing', ticketOrPr: 'T-1', prNumber: 5 },
      { ...run, id: 'r2', status: 'done', ticketOrPr: 'T-2', prNumber: 6 },
    ],
    monitors: [monitor(5), monitor(6)],
  });
  const row = inFlight.find(({ key }) => key === 'run:r2');
  assert.equal(row?.detail, 'app-farm · Waits on PR #5 to merge');
  assert.deepEqual(
    row?.links?.map(({ label }) => label),
    ['PR #6', 'PR #5'],
  );
});

test('jumps to two PRs with one number name their repo', () => {
  const session = lane('ui', 'running', [7]);
  const [link] = session.workLinks!.prs;
  session.workLinks!.prs.push({
    ...link!,
    repo: 'acme/docs',
    url: 'https://github.com/acme/docs/pull/7',
  });
  assert.deepEqual(
    build({ sessions: [session] }).inFlight[0]?.links?.map(({ label }) => label),
    ['acme/app #7', 'acme/docs #7'],
  );
});

test('chat cards keep the hidden count exact when they push rows past the limit', () => {
  const waiting = ['a', 'b', 'c'].map((id) =>
    lane(id, 'waiting', [], { pendingRequestSince: TODAY }),
  );
  const card = { kindLabel: 'Choice', title: 'Pick', summary: '', decisionState: 'open' } as const;
  const sections = withLivePlanChatCards(
    build({ sessions: waiting, limit: 2 }),
    [{ ...card, cardKey: 'c1' }],
    2,
  );
  assert.deepEqual(
    sections.needsYourCall.map(({ key }) => key),
    ['card:c1', 'session:local/a'],
  );
  assert.equal(sections.hidden.needsYourCall, 2);
});
