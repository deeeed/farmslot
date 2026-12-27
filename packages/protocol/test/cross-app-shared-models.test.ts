import assert from 'node:assert/strict';
import test from 'node:test';

import {
  EXECUTION_PLAN_TABS,
  filterPlanMultiplexerInputs,
  formatParkedRunCategoryLabel,
  formatPlanSpendUsd,
  formatQueueRestoreTriggerLabel,
  isExecutionPlanTab,
} from '../src/client-cache/execution-plan-view.js';
import type { QueueItem } from '../src/contracts/dispatch.js';
import type { SlotStatus } from '../src/contracts/slots.js';
import type { InteractiveChoiceCard } from '../src/interactive-cards.js';
import {
  formatUnansweredChoiceHint,
  summarizeChoiceAnswers,
  summarizeDispatchSelection,
  unansweredChoiceQuestions,
} from '../src/native-session-models/interactive-card-summaries.js';
import {
  activeRunStepName,
  isOpsDockAttentionRunStatus,
  opsDockTimestampMs,
  readDecisionRecordKind,
  selectOpsDockActiveRuns,
  sortOpsDockDecisions,
} from '../src/native-session-models/ops-dock.js';
import { formatDecisionTypeLabel } from '../src/runs/decision-type-label.js';
import type { RunListRow } from '../src/runs/list-row.js';
import { formatRunStatusLabel, runStepStatusMark } from '../src/runs/run-status-label.js';

function makeSlot(slot: string, project: string, machine: string): SlotStatus {
  return {
    slot,
    project,
    machine,
    lifecycle: 'idle',
    phase: 'idle',
    agent: 'idle',
    branch: 'main',
    enabled: true,
  } as SlotStatus;
}

function makeRun(overrides: Partial<RunListRow>): RunListRow {
  return {
    id: 'run-1234567890',
    familyId: 'fam-1',
    lane: 'production',
    flowType: 'dev',
    status: 'monitoring',
    project: 'proj-a',
    ticketOrPr: 'ISSUE-1',
    slotId: 'm1-s1',
    branch: 'feat/test',
    createdAt: '2026-12-01T10:00:00Z',
    updatedAt: '2026-12-01T10:05:00Z',
    decisions: [],
    steps: [],
    ...overrides,
  } as RunListRow;
}

function makeQueueItem(overrides: Partial<QueueItem>): QueueItem {
  return {
    id: 'q-1',
    kind: 'dispatch',
    status: 'queued',
    project: 'proj-a',
    priority: 1,
    createdAt: '2026-12-01T10:00:00Z',
    ...overrides,
  } as QueueItem;
}

test('unanswered choice questions are numbered from 1 and described for the submit hint', () => {
  const question = (id: string) => ({ id, prompt: id, options: [{ label: 'Yes' }] });
  const single: InteractiveChoiceCard = {
    kind: 'choice',
    title: 'One',
    questions: [question('q1')],
  };
  const multi: InteractiveChoiceCard = {
    kind: 'choice',
    title: 'Three',
    questions: [question('q1'), question('q2'), question('q3')],
  };
  const answered = (...ids: string[]) => new Map(ids.map((id) => [id, ['Yes']]));

  assert.equal(
    formatUnansweredChoiceHint(single, new Map()),
    'Select an option or type a custom answer',
  );
  assert.equal(
    formatUnansweredChoiceHint(
      { ...single, questions: [{ ...question('q1'), allowCustom: false }] },
      new Map(),
    ),
    'Select an option',
  );
  assert.equal(formatUnansweredChoiceHint(single, answered('q1')), '');

  assert.deepEqual(unansweredChoiceQuestions(multi, new Map([['q2', []]])), [1, 2, 3]);
  assert.deepEqual(unansweredChoiceQuestions(multi, answered('q2')), [1, 3]);
  assert.equal(formatUnansweredChoiceHint(multi, answered('q2')), 'Answer 2 remaining questions');
  assert.equal(
    formatUnansweredChoiceHint(multi, answered('q2', 'q3')),
    'Answer question 1 to submit',
  );
  assert.equal(formatUnansweredChoiceHint(multi, answered('q1', 'q2', 'q3')), '');
});

test('summarizeChoiceAnswers and summarizeDispatchSelection format compact receipts', () => {
  const card: InteractiveChoiceCard = {
    kind: 'choice',
    title: 'Pick mode',
    questions: [
      { id: 'q1', prompt: 'Scope', options: [{ label: 'Full' }] },
      { id: 'q2', prompt: 'Checks', options: [{ label: 'Lint' }, { label: 'Tests' }] },
    ],
  };

  assert.equal(
    summarizeChoiceAnswers(
      card,
      new Map([
        ['q1', [' Full ']],
        ['q2', ['Lint', ' ', 'Tests']],
      ]),
    ),
    'Full · Lint, Tests',
  );
  assert.equal(summarizeChoiceAnswers(card, new Map()), 'Submitted');

  assert.equal(
    summarizeDispatchSelection({
      project: ' farmslot ',
      task: 'PR #12',
      flow: 'dev',
      runner: 'codex',
      model: 'gpt-6.1-sol',
      effort: 'high',
      slot: 'm1-s1',
      machine: 'm1',
    }),
    'farmslot · PR #12 · dev · codex / gpt-6.1-sol / high · m1-s1',
  );
  assert.equal(summarizeDispatchSelection({ machine: 'm2' }), 'm2');
  assert.equal(summarizeDispatchSelection({}), 'Confirmed defaults');
});

test('execution-plan view helpers filter inputs and format plan labels consistently', () => {
  assert.equal(EXECUTION_PLAN_TABS.length, 3);
  assert.equal(isExecutionPlanTab('queue'), true);
  assert.equal(isExecutionPlanTab('graph'), true);
  assert.equal(isExecutionPlanTab('ideas'), true);
  assert.equal(isExecutionPlanTab('other'), false);

  const slots = [makeSlot('m1-s1', 'proj-a', 'm1'), makeSlot('m2-s1', 'proj-b', 'm2')];
  const runs = [
    makeRun({ id: 'r1', project: 'proj-a', slotId: 'm1-s1' }),
    makeRun({
      id: 'r2',
      project: 'proj-a',
      slotId: null,
      park: { machine: 'm2' } as RunListRow['park'],
    }),
    makeRun({ id: 'r3', project: 'proj-b', slotId: 'm2-s1' }),
  ];
  const queueItems = [
    makeQueueItem({ id: 'q1', project: 'proj-a', slotId: 'm1-s1' }),
    makeQueueItem({ id: 'q2', project: 'proj-a', restoreMachineId: 'm2' }),
    makeQueueItem({ id: 'q3', project: 'proj-b', slotId: 'm2-s1' }),
  ];

  const filtered = filterPlanMultiplexerInputs({
    slots,
    runs,
    queueItems,
    projects: ['proj-a'],
    machines: ['m1'],
  });
  assert.deepEqual(
    filtered.slots.map((s) => s.slot),
    ['m1-s1'],
  );
  assert.deepEqual(
    filtered.runs.map((r) => r.id),
    ['r1'],
  );
  assert.deepEqual(
    filtered.queueItems.map((q) => q.id),
    ['q1'],
  );

  assert.equal(formatPlanSpendUsd(12.345), '$12.35');
  assert.equal(formatPlanSpendUsd(0), '$0.00');
  assert.equal(formatPlanSpendUsd(-1), '$0.00');
  assert.equal(formatPlanSpendUsd(Number.NaN), '$0.00');

  assert.equal(formatQueueRestoreTriggerLabel('ci-failed'), 'CI failed');
  assert.equal(formatQueueRestoreTriggerLabel('decision-resolved'), 'Decision resolved');
  assert.equal(formatQueueRestoreTriggerLabel('review-feedback'), 'Review feedback');
  assert.equal(formatQueueRestoreTriggerLabel('upstream-unblocked'), 'Upstream unblocked');
  assert.equal(formatQueueRestoreTriggerLabel('restack'), 'Stack restack');
  assert.equal(formatQueueRestoreTriggerLabel('retarget-base'), 'Retarget base');
  assert.equal(formatQueueRestoreTriggerLabel('manual'), 'Manual');
  assert.equal(formatQueueRestoreTriggerLabel(undefined), 'Restore');

  assert.equal(formatParkedRunCategoryLabel('detachedCiWatch'), 'Detached CI');
  assert.equal(formatParkedRunCategoryLabel('needsDecision'), 'Needs Decision');
  assert.equal(formatParkedRunCategoryLabel('paused'), 'Paused');
});

test('formatDecisionTypeLabel formats explicit and prefixed decision types', () => {
  assert.equal(formatDecisionTypeLabel('collision_check'), 'Collision check');
  assert.equal(formatDecisionTypeLabel('ci_ci_failed'), 'CI failed');
  assert.equal(formatDecisionTypeLabel('ci_merge_conflict'), 'Merge conflict');
  assert.equal(formatDecisionTypeLabel('ci_review_comments_early'), 'Early review comments');
  assert.equal(formatDecisionTypeLabel('recipe_strategy'), 'Recipe strategy');
  assert.equal(formatDecisionTypeLabel('engine_result_decision'), 'Engine Result Decision');
  assert.equal(formatDecisionTypeLabel('monitor_stuck_check'), 'Monitor Stuck Check');
  assert.equal(formatDecisionTypeLabel('ci_custom_alert'), 'CI Custom Alert');
  assert.equal(formatDecisionTypeLabel('custom_gate'), 'Custom Gate');
});

test('ops-dock helpers prioritize attention runs, resolve active steps, and sort decisions', () => {
  assert.equal(isOpsDockAttentionRunStatus('needs-decision'), true);
  assert.equal(isOpsDockAttentionRunStatus('monitoring'), false);
  assert.equal(readDecisionRecordKind({ kind: 'result-decision' }), 'result-decision');
  assert.equal(readDecisionRecordKind(null), undefined);
  assert.equal(opsDockTimestampMs('not-a-date'), 0);

  assert.equal(
    activeRunStepName([
      { name: 'prepare', status: 'done' },
      { name: 'review', status: 'running' },
    ]),
    'review',
  );
  assert.equal(
    activeRunStepName([
      { name: 'prepare', status: 'done' },
      { name: 'test', status: 'failed' },
      { name: 'publish', status: 'failed' },
    ]),
    'publish',
  );

  const sortedDecisions = sortOpsDockDecisions([
    { id: 'old', createdAt: '2026-12-01T08:00:00Z' },
    { id: 'new', createdAt: '2026-12-01T12:00:00Z' },
  ]);
  assert.deepEqual(
    sortedDecisions.map((d) => d.id),
    ['new', 'old'],
  );

  const selection = selectOpsDockActiveRuns(
    [
      makeRun({
        id: 'run-normal-1',
        status: 'monitoring',
        updatedAt: '2026-12-01T11:00:00Z',
        steps: [{ name: 'monitor', status: 'running' }],
      }),
      makeRun({
        id: 'run-blocked-1',
        status: 'blocked',
        updatedAt: '2026-12-01T09:00:00Z',
        steps: [{ name: 'test', status: 'failed' }],
      }),
      makeRun({
        id: 'run-decision-1',
        status: 'needs-decision',
        updatedAt: '2026-12-01T08:00:00Z',
      }),
    ],
    2,
  );
  assert.equal(selection.totalActiveRuns, 3);
  assert.equal(selection.overflowRunCount, 1);
  assert.deepEqual(
    selection.activeRuns.map((r) => ({
      id: r.id,
      attention: r.needsAttention,
      step: r.activeStep,
    })),
    [
      { id: 'run-decision-1', attention: true, step: undefined },
      { id: 'run-blocked-1', attention: true, step: 'test' },
    ],
  );

  const [queued] = selectOpsDockActiveRuns([
    makeRun({
      id: 'run-queued-1',
      status: 'slot-finding',
      updatedAt: '2026-12-01T12:00:00Z',
      decisions: [
        {
          id: 'd-queued',
          type: 'engine_no_suitable_slot',
          title: 'Waiting',
          description: '',
          actions: [],
          createdAt: '2026-12-01T12:00:00Z',
          payload: { kind: 'slot_picker', queue: { slots: [{ slotId: 'q-1' }], total: 1 } },
        },
      ],
    } as Partial<RunListRow>),
  ]).activeRuns;
  assert.equal(queued?.statusLabel, 'Queued');
  assert.equal(queued?.needsAttention, false);
});

test('formatRunStatusLabel and runStepStatusMark return expected display strings', () => {
  assert.equal(formatRunStatusLabel('human-gating'), 'Awaiting review');
  assert.equal(formatRunStatusLabel('ci-watching'), 'CI watch');
  assert.equal(formatRunStatusLabel('slot-finding'), 'Finding slot');
  assert.equal(runStepStatusMark('done'), '✓');
  assert.equal(runStepStatusMark('running'), '●');
  assert.equal(runStepStatusMark('failed'), '✕');
  assert.equal(runStepStatusMark('blocked'), '!');
  assert.equal(runStepStatusMark('skipped'), '–');
  assert.equal(runStepStatusMark('pending'), '○');
});
