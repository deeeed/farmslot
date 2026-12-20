import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { NativeSessionInfo, PendingDecision, RunListRow } from '@farmslot/protocol';

import {
  buildNeedsYouQueue,
  decisionUrgency,
  NEEDS_YOU_FILTER_FIELD,
  type NeedsYouFilter,
  needsYouFilterCounts,
  type NeedsYouInput,
  needsYouItems,
  needsYouKeyAction,
  retainNeedsYouKey,
  runWaitsAtHumanGate,
  stepNeedsYouKey,
  waitAgeLabel,
} from './needs-you-model.js';

const at = (minute: number) => new Date(Date.UTC(2026, 11, 20, 10, minute)).toISOString();

function decision(
  id: string,
  type: PendingDecision['type'],
  minute: number,
  extra: Partial<PendingDecision> = {},
): PendingDecision {
  return {
    id,
    type,
    slotId: null,
    title: id,
    description: '',
    context: {},
    actions: [],
    createdAt: at(minute),
    ...extra,
  };
}

const meta = (runId: string): PendingDecision['runMeta'] => ({
  runId,
  flowType: 'dev',
  ticketOrPr: 'DEMO-1',
});

function chat(id: string, minute: number): NativeSessionInfo {
  return {
    id,
    executionNodeId: 'mac-1',
    cwd: '/work/shop',
    state: 'waiting',
    name: `chat ${id}`,
    pendingRequestSince: at(minute),
  } as NativeSessionInfo;
}

function run(id: string, status: RunListRow['status'], extra: Partial<RunListRow> = {}) {
  return {
    id,
    familyId: id,
    flowType: 'dev',
    status,
    project: 'shop',
    ticketOrPr: 'DEMO-1',
    summary: `Run ${id}`,
    slotId: null,
    steps: [],
    decisions: [],
    ...extra,
  } as RunListRow;
}

const queue = (input: Partial<NeedsYouInput>) =>
  buildNeedsYouQueue({
    decisions: [],
    waitingSessions: [],
    activeRuns: [],
    filters: { projects: [], machines: [] },
    slots: [],
    ...input,
  });
const keys = (items: readonly { key: string }[]) => items.map((item) => item.key);

test('only known background work is not urgent, so a new gate type is never hidden', () => {
  for (const type of [
    'blocked_alert',
    'plan_confirmation',
    'collision_check',
    'review_posting',
    'ci_ci_failed',
    'ci_anything_new',
    'engine_human_gate',
    'engine_something_new',
    'recipe_strategy',
  ] as const)
    assert.equal(decisionUrgency({ type }), 'urgent', type);
  for (const type of ['retrospective', 'improvement', 'engine_learnings_draft'] as const)
    assert.equal(decisionUrgency({ type }), 'review_learnings', type);
  // A run queued for a busy slot offers actions, but needs nobody.
  const payload = { queue: { total: 1, slots: [{ slotId: 'mac-1' }] } };
  assert.equal(decisionUrgency({ type: 'engine_no_suitable_slot', payload }), 'review_learnings');
  assert.equal(decisionUrgency({ type: 'engine_no_suitable_slot' }), 'urgent');
});

test('chats, decisions and gated runs rank together, oldest wait first', () => {
  const result = queue({
    decisions: [
      decision('retro-old', 'retrospective', 0),
      decision('blocked', 'blocked_alert', 20, { slotId: 'a-1' }),
      decision('undated', 'ci_ci_failed', 0, { createdAt: 'not a date' }),
      decision('plan', 'plan_confirmation', 5),
      decision('retro-new', 'retrospective', 30),
    ],
    waitingSessions: [chat('s1', 10)],
    activeRuns: [
      run('r1', 'human-gating', {
        steps: [{ name: 'human-gate', status: 'running', startedAt: at(7) }] as RunListRow['steps'],
      }),
    ],
    slots: [{ slot: 'a-1', machine: 'a', project: 'shop' }],
  });
  assert.deepEqual(keys(result.urgent), [
    'decision:plan',
    'run:r1',
    'session:mac-1:s1',
    'decision:blocked',
    'decision:undated',
  ]);
  assert.deepEqual(keys(result.learnings), ['decision:retro-new', 'decision:retro-old']);
  const blocked = result.urgent.find((item) => item.key === 'decision:blocked');
  assert.deepEqual([blocked?.node, blocked?.project], ['a', 'shop']);
  const waiting = result.urgent.find((item) => item.kind === 'session');
  assert.deepEqual([waiting?.title, waiting?.node, waiting?.project], ['chat s1', 'mac-1', 'shop']);
});

test('the badge counts each thing to answer once, and never background work', () => {
  const gate = decision('gate', 'engine_human_gate', 1, { runMeta: meta('r1') });
  const result = queue({
    decisions: [gate, decision('retro', 'retrospective', 2, { runMeta: meta('r2') })],
    waitingSessions: [chat('s1', 3)],
    activeRuns: [
      run('r1', 'human-gating', { decisions: [gate] as RunListRow['decisions'] }),
      run('r2', 'needs-decision'),
      run('r3', 'monitoring'),
    ],
  });
  assert.deepEqual(keys(result.urgent), ['decision:gate', 'session:mac-1:s1', 'run:r2']);
  assert.deepEqual(needsYouFilterCounts(result), {
    all_urgent: 3,
    sessions: 1,
    run_gates: 2,
    review_learnings: 1,
  });
  const background = queue({ decisions: [decision('retro', 'retrospective', 2)] });
  assert.equal(background.urgent.length, 0);
});

test('a result decision hides the output review it holds as evidence', () => {
  const result = queue({
    decisions: [
      decision('evidence', 'engine_output_review', 1),
      decision('result', 'engine_result_decision', 2, {
        payload: {
          kind: 'result-decision',
          outputReviewDecisionId: 'evidence',
        } as PendingDecision['payload'],
      }),
    ],
  });
  assert.deepEqual(keys(result.urgent), ['decision:result']);
});

test('global filters narrow the decisions', () => {
  const result = queue({
    decisions: [
      decision('here', 'blocked_alert', 1, { slotId: 'a-1' }),
      decision('there', 'blocked_alert', 2, { slotId: 'b-1' }),
    ],
    filters: { projects: [], machines: ['a'] },
    slots: [
      { slot: 'a-1', machine: 'a', project: 'shop' },
      { slot: 'b-1', machine: 'b', project: 'shop' },
    ],
  });
  assert.deepEqual(keys(result.urgent), ['decision:here']);
});

test('a run waits at a gate only while a person has to open it', () => {
  const open = (type: string) =>
    [
      { id: 'd', type, title: '', description: '', actions: [], createdAt: at(1) },
    ] as RunListRow['decisions'];
  assert.equal(runWaitsAtHumanGate(run('a', 'human-gating')), true);
  assert.equal(runWaitsAtHumanGate(run('b', 'needs-decision')), true);
  assert.equal(
    runWaitsAtHumanGate(run('c', 'blocked', { decisions: open('engine_human_gate') })),
    true,
  );
  assert.equal(runWaitsAtHumanGate(run('d', 'blocked')), false, 'a fault, not a gate');
  assert.equal(runWaitsAtHumanGate(run('e', 'monitoring')), false);
  assert.equal(runWaitsAtHumanGate(run('f', 'human-gating', { archivedAt: at(2) })), false);
  assert.equal(
    runWaitsAtHumanGate(run('g', 'needs-decision', { decisions: open('retrospective') })),
    false,
  );
  const reviewing = [{ role: 'review', status: 'working' }] as RunListRow['agentContexts'];
  assert.equal(
    runWaitsAtHumanGate(run('h', 'human-gating', { agentContexts: reviewing })),
    false,
    'the requested review is still running',
  );
});

test('filter chips split the queue and live in the address without changing #decisions', () => {
  const result = queue({
    decisions: [decision('gate', 'blocked_alert', 1), decision('retro', 'retrospective', 2)],
    waitingSessions: [chat('s1', 3)],
  });
  const expected: Record<NeedsYouFilter, string[]> = {
    all_urgent: ['decision:gate', 'session:mac-1:s1'],
    sessions: ['session:mac-1:s1'],
    run_gates: ['decision:gate'],
    review_learnings: ['decision:retro'],
  };
  for (const [filter, shown] of Object.entries(expected) as [NeedsYouFilter, string[]][]) {
    assert.deepEqual(keys(needsYouItems(result, filter)), shown, filter);
    const params = new URLSearchParams();
    NEEDS_YOU_FILTER_FIELD.write(params, filter);
    assert.equal(params.toString(), filter === 'all_urgent' ? '' : `view=${filter}`);
    assert.equal(NEEDS_YOU_FILTER_FIELD.read(params), filter);
  }
  assert.equal(NEEDS_YOU_FILTER_FIELD.read(new URLSearchParams('view=nonsense')), 'all_urgent');
});

test('wait ages read in plain units', () => {
  const start = Date.parse(at(0));
  const label = (minutes: number) => waitAgeLabel(start, start + minutes * 60_000);
  assert.deepEqual([0, 4, 60, 130, 24 * 60, 51 * 60].map(label), [
    '<1m',
    '4m',
    '1h',
    '2h 10m',
    '1d',
    '2d 3h',
  ]);
  assert.equal(label(-5), '<1m', 'a clock ahead of ours is not a negative wait');
  assert.equal(waitAgeLabel(undefined, start), '');
});

test('j and k step within the list, and answering a row keeps the place', () => {
  const rows = ['a', 'b', 'c'];
  assert.equal(stepNeedsYouKey(rows, '', 1), 'a');
  assert.equal(stepNeedsYouKey(rows, '', -1), 'c');
  assert.equal(stepNeedsYouKey(rows, 'a', 1), 'b');
  assert.equal(stepNeedsYouKey(rows, 'c', 1), 'c');
  assert.equal(stepNeedsYouKey(rows, 'a', -1), 'a');
  assert.equal(stepNeedsYouKey([], 'a', 1), '');

  assert.equal(retainNeedsYouKey(rows, ['x', ...rows], 'b'), 'b');
  assert.equal(retainNeedsYouKey(rows, ['a', 'c'], 'b'), 'c');
  assert.equal(retainNeedsYouKey(rows, ['a', 'b'], 'c'), 'b');
  assert.equal(retainNeedsYouKey(['a'], [], 'a'), '');
  assert.equal(retainNeedsYouKey(rows, rows, ''), '');
});

test('keys act on the page, never while typing or on a control', () => {
  const page = { editable: false, terminal: false, control: false };
  assert.equal(needsYouKeyAction({ key: 'j' }, page), 'next');
  assert.equal(needsYouKeyAction({ key: 'k', repeat: true }, page), 'previous');
  assert.equal(needsYouKeyAction({ key: 'Enter' }, page), 'open');
  assert.equal(needsYouKeyAction({ key: 'Escape' }, page), 'clear');
  assert.equal(needsYouKeyAction({ key: 'Enter' }, { ...page, control: true }), null);
  assert.equal(needsYouKeyAction({ key: 'j' }, { ...page, control: true }), 'next');
  for (const key of ['j', 'k', 'Enter', 'Escape']) {
    assert.equal(needsYouKeyAction({ key }, { ...page, editable: true }), null, key);
    assert.equal(needsYouKeyAction({ key }, { ...page, terminal: true }), null, key);
    assert.equal(needsYouKeyAction({ key, metaKey: true }, page), null, key);
    assert.equal(needsYouKeyAction({ key, defaultPrevented: true }, page), null, key);
  }
  assert.equal(needsYouKeyAction({ key: 'Enter', repeat: true }, page), null);
});
