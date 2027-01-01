import assert from 'node:assert/strict';
import test, { mock, type TestContext } from 'node:test';

import { act } from 'react';

import {
  type FleetHealthSnapshot,
  type FleetNodeHealth,
  Methods,
  type NativeSessionObservableWork,
  type QueueItem,
  type RoadmapItem,
  type RunStep,
} from '@farmslot/protocol';

import { AT, chat, decision, idea, run, slot } from './home-data.fixtures';
import {
  answer,
  control,
  copied,
  coverHome,
  has,
  leaveHome,
  mountHome,
  ownNoChats,
  press,
  readers,
  seed,
  sent,
  settle,
  viewParams,
  visited,
  waitFor,
} from './progress-home.fixtures';

mock.module('../review-dispatch/ReviewDispatchPicker', {
  namedExports: { ReviewDispatchPicker: () => null },
});

async function home(t: TestContext, setUp?: () => void) {
  const mounted = await mountHome(setUp);
  t.after(mounted.unmount);
  return mounted;
}
const holdDecisions = (...decisions: ReturnType<typeof decision>[]) => {
  answer(Methods.DECISION_LIST, () => ({ decisions }));
  return seed({ decisions });
};

test('a decision is only opened from its card, never answered there', async (t) => {
  const { text } = await home(t);
  const runMeta = { runId: 'r1', flowType: 'dev', ticketOrPr: 'X-1' } as const;
  await holdDecisions(
    decision('d1'),
    decision('out', {
      runMeta,
      payload: { kind: 'output-review', manifestDigest: 'digest', reportPath: 'report.md' },
    }),
    decision('gate', {
      runMeta,
      payload: { kind: 'no-change', disposition: 'already_fixed' },
    }),
  );
  assert.equal(has('home-call-action-d1-yes'), false);
  // Only a run's gate moves on to the run; the other two stay in the decision workspace.
  assert.equal(text().match(/Open decision →/g)?.length, 2);
  assert.equal(text().match(/Open run →/g)?.length, 1);
  await press('home-call-open-decision:out');
  assert.match(JSON.stringify(visited.at(-1)), /\/decision\/\[id\].*out.*r1/);
  assert.deepEqual(sent(Methods.DECISION_RESOLVE), []);
});

test('a decision that needs its own screen, a waiting chat and a run each open there', async (t) => {
  const { text } = await home(t, () =>
    answer(Methods.NATIVE_SESSION_LIST, () => ({
      sessions: [
        chat('asks', { state: 'waiting', pendingRequestSince: AT }),
        chat('submitting', { state: 'waiting', queuedCount: 1 }),
        chat('queued-idle', { state: 'idle', queuedCount: 2 }),
      ],
    })),
  );
  await holdDecisions(decision('imp', { type: 'improvement' }), decision('d1'));
  assert.equal(has('home-call-decision:imp'), false, 'an improvement blocks no run');
  assert.ok(has('home-call-session:alpha:asks'));
  assert.equal(
    has('home-call-session:alpha:submitting'),
    false,
    'transient waiting without pendingRequestSince must not appear in Needs your call',
  );
  assert.equal(
    has('home-call-session:alpha:queued-idle'),
    false,
    'idle chat with queued messages must not appear in Needs your call',
  );
  assert.match(text(), /submitting.*Turn running/);
  assert.match(text(), /queued-idle.*Message queued/);
  await press('home-call-open-session:alpha:asks');
  await press('home-call-open-decision:d1');
  assert.equal(visited.length, 2);
  assert.match(JSON.stringify(visited[0]), /asks/);
  assert.match(JSON.stringify(visited[1]), /\/decision\/\[id\].*d1/);
});

const work: NativeSessionObservableWork = {
  id: 'f'.repeat(32),
  title: 'Ship the lane',
  state: 'running',
  done: 1,
  total: 2,
  verifiedPass: false,
  updatedAt: 1_797_900_000_000,
};

test('active work opens the Work Inspector in place, and its tab is part of the view', async (t) => {
  const { text } = await home(t, () =>
    answer(Methods.NATIVE_SESSION_LIST, () => ({
      sessions: [
        chat('lane', { observableWork: work }),
        chat('finished', { observableWork: { ...work, title: 'Old lane', state: 'done' } }),
        chat('busy', { state: 'running' }),
      ],
    })),
  );
  await seed({ runs: [run('run-1'), run('run-2', { status: 'done' })] });
  assert.doesNotMatch(text(), /Old lane/);
  assert.equal(has('home-work-run:run-2'), false);
  const { sessionRowKey } = await import('./active-work-rows');
  await press(`home-work-${sessionRowKey(chat('lane'))}`);
  await waitFor(() => has('inspector'), 'the lazy Work Inspector is on screen');
  assert.match(text(), /Ship the lane \/ steps/);
  await press('inspector-git');
  assert.match(text(), /Ship the lane \/ git/);
  assert.match(viewParams(), /git/);
  await press('inspector');
  assert.equal(has('inspector'), false);
  assert.equal(viewParams(), '', 'a closed inspector leaves nothing in the link');
  await press('home-work-run:run-1');
  assert.deepEqual(visited, [{ pathname: '/run/[id]', params: { id: 'run-1' } }]);
  await press(`home-work-${sessionRowKey(chat('lane'))}`);
  await press('inspector-open-chat');
  const { nativeSessionHref } = await import('../../lib/sessions-screen');
  assert.deepEqual(visited[1], nativeSessionHref(chat('lane')));
});

const queued = (id: string, extra: Partial<QueueItem> = {}): QueueItem => ({
  id,
  project: 'wallet',
  ticketOrPr: id,
  flowType: 'fix-bug',
  status: 'queued',
  priority: 10,
  createdAt: AT,
  ...extra,
});

test('dispatches waiting for a slot show above active work and open the queue', async (t) => {
  const { text } = await home(t, () =>
    answer(Methods.DISPATCH_QUEUE_LIST, () => ({
      items: [
        queued('TEAM-7', { waitingReason: 'No free slot' }),
        queued('TEAM-8', { priority: 1 }),
        queued('OTHER-1', { project: 'other' }),
        queued('TEAM-9', { status: 'cancelled' }),
      ],
    })),
  );
  assert.match(text(), /Dispatch queue \(3\).*TEAM-8 · queued.*TEAM-7 · No free slot.*Active work/);
  assert.doesNotMatch(text(), /TEAM-9/);
  const { useFilterStore } = await import('../../store/filters');
  const { filters } = useFilterStore.getState();
  const filterProjects = (projects: string[]) =>
    act(async () => useFilterStore.setState({ filters: { ...filters, projects } }));
  t.after(() => useFilterStore.setState({ filters }));
  await filterProjects(['other']);
  assert.match(text(), /Dispatch queue \(1\).*OTHER-1 · queued/);
  assert.doesNotMatch(text(), /TEAM-7/);
  await press('companion-pending-dispatches');
  assert.deepEqual(visited, ['/dispatch-queue']);
  await filterProjects(['wallet']);
  assert.match(text(), /Dispatch queue \(2\)/);
});

test('an empty queue takes no room on Home', async (t) => {
  await home(t, () => answer(Methods.DISPATCH_QUEUE_LIST, () => ({ items: [] })));
  assert.ok(sent(Methods.DISPATCH_QUEUE_LIST).length, 'Home read the queue');
  assert.equal(has('companion-pending-dispatches'), false);
});

test('a refused queue read is named on Home, and its retry brings the banner', async (t) => {
  const { text } = await home(t, () =>
    answer(Methods.DISPATCH_QUEUE_LIST, () => {
      throw new Error('The gateway is busy');
    }),
  );
  assert.match(text(), /Failed: dispatch queue/);
  assert.equal(has('companion-pending-dispatches'), false);
  answer(Methods.DISPATCH_QUEUE_LIST, () => ({ items: [queued('TEAM-7')] }));
  await press('read-status');
  assert.match(text(), /Dispatch queue \(1\)/);
  assert.equal(has('read-status'), false);
});

test('Home behind another tab stops reading the queue and keeps its banner', async (t) => {
  const { text } = await home(t, () =>
    answer(Methods.DISPATCH_QUEUE_LIST, () => ({ items: [queued('TEAM-7')] })),
  );
  const { dispatchQueuePlanningQuery } = await import('../planning/planning-resources');
  assert.ok(readers(dispatchQueuePlanningQuery) > 0);
  await coverHome();
  assert.equal(readers(dispatchQueuePlanningQuery), 0);
  assert.match(text(), /Dispatch queue \(1\)/);
});

test('a failed preparation that a retry replaced is not active work', async (t) => {
  await home(t);
  const prepare = (status: RunStep['status']): RunStep[] => [{ name: 'prepare', status }];
  await seed({
    runs: [
      run('retry', {
        familyId: 'one',
        createdAt: '2026-12-20T11:00:00.000Z',
        steps: prepare('done'),
      }),
      run('first', { familyId: 'one', status: 'failed', steps: prepare('failed') }),
    ],
  });
  assert.ok(has('home-work-run:retry'));
  assert.equal(has('home-work-run:first'), false);
});

test('an account that owns no chats still learns that nothing is running', async (t) => {
  await seed({});
  const { text } = await home(t, ownNoChats);
  assert.match(text(), /Nothing is running/);
});

const ready = (id: string, body: string): RoadmapItem => idea(id, { stage: 'refined', body });
const SPEC = 'Do it\n\n## Acceptance Criteria\n\n- [ ] works\n';

test('Ideas stand in their four stages, each with its one next step', async (t) => {
  const { text } = await home(t, () =>
    answer(Methods.ROADMAP_LIST, () => ({
      items: [
        idea('a'),
        idea('b', { stage: 'refining' }),
        ready('c', SPEC),
        idea('d', { stage: 'promoted' }),
        idea('e', { stage: 'parked' }),
      ],
    })),
  );
  const at = ['Captured · 1', 'Refining · 1', 'Ready · 1', 'Dispatched · 1'].map((stage) =>
    text().indexOf(stage),
  );
  assert.ok(at.every((place, index) => place > (at[index - 1] ?? -1)));
  assert.equal(has('home-idea-e'), false);
  answer(Methods.ROADMAP_REFINE, () => ({
    nativeSession: { sessionId: 'refine-a', executionNodeId: 'alpha' },
  }));
  await press('home-idea-act-a');
  assert.deepEqual(sent(Methods.ROADMAP_REFINE), [
    { itemId: 'a', expectedHash: 'hash-a', launch: true, transport: 'native' },
  ]);
  assert.match(JSON.stringify(visited), /refine-a/);
  await press('home-idea-act-d');
  assert.equal(visited.at(-1), '/dispatch-queue');
});

test('a refinement chat that opens after the operator left is offered, not forced', async (t) => {
  const { text } = await home(t, () =>
    answer(Methods.ROADMAP_LIST, () => ({ items: [idea('a')] })),
  );
  answer(Methods.ROADMAP_REFINE, () => {
    leaveHome();
    return { nativeSession: { sessionId: 'refine-a', executionNodeId: 'alpha' } };
  });
  await press('home-idea-act-a');
  assert.deepEqual(visited, []);
  assert.match(text(), /The chat for “Idea a” is ready/);
});

test('promote sends the drafts refinement saved, and an idea without criteria stays put', async (t) => {
  const { text } = await home(t, () =>
    answer(Methods.ROADMAP_LIST, () => ({ items: [ready('c', 'Short'), ready('n', 'No specs')] })),
  );
  answer(Methods.ROADMAP_PROMOTION_DRAFT_LIST, ({ itemId }) => ({
    drafts: itemId === 'c' ? [{ path: 'c.md' }] : [],
  }));
  answer(Methods.ROADMAP_PROMOTION_DRAFT_GET, ({ path }) => ({
    path,
    content: `---\nproject: wallet\n---\n# Batch reads\n\n${SPEC}`,
  }));
  answer(Methods.ROADMAP_PROMOTE, () => ({ backlogItems: [{}] }));
  await press('home-idea-act-c');
  const [promoted] = sent(Methods.ROADMAP_PROMOTE);
  assert.equal(promoted?.expectedHash, 'hash-c');
  assert.match(JSON.stringify(promoted?.specs), /"project":"wallet","title":"Batch reads"/);
  assert.match(text(), /on the dispatch queue as 1 spec\./);
  await press('home-idea-act-n');
  assert.match(text(), /no acceptance criteria yet/);
  assert.equal(sent(Methods.ROADMAP_PROMOTE).length, 1);
});

test('Lead Mode is saved with the operator’s preferences and shown at once', async (t) => {
  const { text } = await home(t, () =>
    answer(Methods.NATIVE_SESSION_LIST, () => ({
      sessions: [chat('lead'), chat('worker', { workerManaged: true })],
    })),
  );
  assert.match(text(), /Co-Pilot · \$0 idle/);
  await press('home-lead-pill');
  await press('lead-mode-pinned');
  assert.equal(has('lead-mode-chat-worker'), false);
  await press('lead-mode-chat-lead');
  assert.deepEqual(sent(Methods.OPERATOR_PREFS_SET), [
    {
      preferences: {
        'lead.mode': {
          mode: 'pinned',
          executionNodeId: 'alpha',
          sessionId: 'lead',
          label: 'lead @ alpha',
        },
      },
    },
  ]);
  assert.equal(has('lead-mode-sheet'), false);
  assert.match(text(), /Messages go to lead @ alpha/);
  await press('home-lead-pill');
  answer(Methods.OPERATOR_PREFS_SET, () => {
    throw new Error('Gateway busy');
  });
  await press('lead-mode-off');
  assert.ok(has('lead-mode-sheet'), 'a refused save keeps the sheet');
  assert.match(text(), /Lead Mode was not saved: Gateway busy/);
  assert.match(text(), /Messages go to lead @ alpha/);
  await press('lead-mode-close');
  await press('home-lead-pill');
  assert.doesNotMatch(text(), /was not saved/, 'opened again, the old failure is gone');

  let refuse: (error: Error) => void = () => {};
  answer(Methods.OPERATOR_PREFS_SET, () => new Promise((_, reject) => (refuse = reject)));
  await press('lead-mode-off');
  await press('lead-mode-close');
  assert.ok(has('lead-mode-sheet'), 'it stays open until the save is settled');
  refuse(new Error('Gateway busy'));
  await settle();
  assert.match(text(), /was not saved/);
  await press('lead-mode-close');
  assert.equal(has('lead-mode-sheet'), false);
});

const node = (machine: string, extra: Partial<FleetNodeHealth> = {}): FleetNodeHealth => ({
  machine,
  online: true,
  connected: true,
  draining: false,
  build: { behind: false, freshness: 'current' },
  captureHelper: { status: 'ok', version: '0.4.2' },
  cli: [],
  parity: [],
  severity: 'healthy',
  reasons: [],
  ...extra,
});
const health: FleetHealthSnapshot = {
  epoch: 'one',
  revision: 1,
  generatedAt: AT,
  checkedAt: { fast: AT, parity: AT },
  errors: [],
  gateway: {
    severity: 'healthy',
    version: '1.2.3',
    protocolVersion: '7',
    uptimeSec: 60,
    drain: { draining: false },
    connectedNodes: 2,
    totalNodes: 2,
    checks: [],
  },
  nodes: [
    node('alpha'),
    node('beta', { build: { behind: true, freshness: 'behind', updateCommand: 'deploy beta' } }),
  ],
  incidents: [],
};

test('the Fleet pill names skew, and its sheet only reads, copies and previews', async (t) => {
  await seed({ slots: [slot('a-1'), slot('a-2', { lifecycle: 'busy' })] });
  const { text } = await home(t, () => {
    answer(Methods.FLEET_HEALTH_GET, () => ({ snapshot: health }));
    answer(Methods.PROVIDER_ACCOUNTS_SNAPSHOT, () => ({
      checkedAt: AT,
      machines: [
        {
          machine: 'alpha',
          checkedAt: AT,
          runners: [
            {
              runner: 'claude',
              status: 'connected',
              activeLabel: 'main',
              usage: {
                accountEmail: null,
                remainingPercent: 37,
                usedPercent: 63,
                resetsAt: null,
                loginMethod: null,
                source: 'oauth',
              },
            },
          ],
        },
      ],
    }));
    answer(Methods.FLEET_WORKTREES_PRUNE, () => ({
      machine: 'alpha',
      repo: '/repo',
      apply: false,
      removed: [{ path: '/repo-old', reason: 'merged' }],
      kept: [],
      failed: [],
    }));
  });
  assert.match(text(), /Fleet · 2 nodes · 1 skew/);
  assert.deepEqual(sent(Methods.PROVIDER_ACCOUNTS_SNAPSHOT), [], 'quotas are read when opened');
  await press('home-fleet-pill');
  assert.match(text(), /1 active · 1 ready of 2 slots/);
  assert.match(text(), /Older build than the gateway/);
  assert.match(text(), /37% left/);
  await press('fleet-sheet-copy-beta');
  assert.deepEqual(copied, ['deploy beta']);
  await press('fleet-sheet-preview');
  assert.deepEqual(sent(Methods.FLEET_WORKTREES_PRUNE), [{}], 'a preview never applies');
  assert.match(text(), /1 finished worktree could go on alpha\. Nothing was removed/);
  await press('fleet-sheet-open');
  assert.deepEqual(visited, ['/fleet-health']);
  assert.equal(control('home-fleet-pill').disabled, undefined);
});
