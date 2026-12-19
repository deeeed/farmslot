import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  InteractiveDispatchCard,
  RunListRow,
  TaskProgressResult,
  TaskProgressStructured,
} from '@farmslot/protocol';

import { createSeededDispatchPicker } from '../src/dispatch-card-picker.js';
import {
  buildNativeRunProgressModel,
  nativeRunProgressQueryTarget,
  selectMatchingNativeTaskProgress,
} from '../src/native-run-progress.js';
import type { ReviewDispatchCatalog } from '../src/types.js';

const TEST_CATALOG: ReviewDispatchCatalog = {
  runners: [
    {
      id: 'claude',
      allowCustomModels: true,
      defaultModel: 'claude-sonnet-4-6',
      defaultEffort: 'medium',
      efforts: ['low', 'medium', 'high'],
      models: [{ id: 'claude-sonnet-4-6' }, { id: 'claude-opus-4-6' }],
    },
    {
      id: 'codex',
      allowCustomModels: false,
      defaultModel: 'gpt-6.1-sol',
      defaultEffort: 'medium',
      efforts: ['low', 'medium', 'high'],
      models: [{ id: 'gpt-6.1-sol', efforts: ['low', 'medium', 'high'] }],
    },
  ],
};

function makeRun(overrides: Partial<RunListRow> = {}): RunListRow {
  return {
    id: 'run-1',
    familyId: 'fam-1',
    lane: 'production',
    flowType: 'dev',
    status: 'reviewing',
    project: 'fixture',
    ticketOrPr: 'TEST-42',
    slotId: 'slot-1',
    branch: 'feat/test',
    taskFile: 'tasks/test/TASK.md',
    activeTaskFile: 'tasks/test/REVIEW.md',
    createdAt: '2026-12-01T10:00:00Z',
    updatedAt: '2026-12-01T10:05:00Z',
    decisions: [],
    steps: [
      { name: 'prepare', status: 'done' },
      { name: 'review', status: 'running', detail: 'Checking PR' },
    ],
    ...overrides,
  } as RunListRow;
}

function makeStructuredProgress(timing?: TaskProgressStructured['timing']): TaskProgressStructured {
  return {
    schema: {
      flowType: 'dev',
      title: 'Review',
      totalSteps: 2,
      phases: [
        {
          name: 'Review',
          steps: [
            { index: 1, name: 'Inspect diff' },
            { index: 2, name: 'Run checks' },
          ],
        },
      ],
    },
    phases: [
      {
        name: 'Review',
        completedSteps: 1,
        totalSteps: 2,
        steps: [
          { index: 1, name: 'Inspect diff', status: 'done' },
          {
            index: 2,
            name: 'Run checks',
            status: 'running',
            subtask: {
              id: 'sub-checks',
              status: 'running',
              lastEventAt: null,
              source: {
                kind: 'inline',
                sha256: 'a'.repeat(64),
                renderedSha256: 'b'.repeat(64),
              },
              progress: {
                schema: {
                  flowType: 'dev',
                  title: 'Subtask',
                  totalSteps: 2,
                  phases: [
                    {
                      name: 'Subtask',
                      steps: [
                        { index: 1, name: 'Lint' },
                        { index: 2, name: 'Unit tests' },
                      ],
                    },
                  ],
                },
                phases: [
                  {
                    name: 'Subtask',
                    completedSteps: 1,
                    totalSteps: 2,
                    steps: [
                      { index: 1, name: 'Lint', status: 'done' },
                      { index: 2, name: 'Unit tests', status: 'running' },
                    ],
                  },
                ],
                completedSteps: 1,
                totalSteps: 2,
                currentStep: 'Unit tests',
                currentPhase: 'Subtask',
              },
            },
          },
        ],
      },
    ],
    completedSteps: 1,
    totalSteps: 2,
    currentStep: 'Run checks',
    currentPhase: 'Review',
    ...(timing ? { timing } : {}),
  };
}

test('createSeededDispatchPicker applies valid card hints and safely ignores invalid hints', () => {
  const validCard: InteractiveDispatchCard = {
    kind: 'dispatch',
    title: 'Run task',
    runner: 'codex',
    model: 'gpt-6.1-sol',
    effort: 'high',
  };
  const seeded = createSeededDispatchPicker(validCard, TEST_CATALOG);
  assert.equal(seeded.selection?.runner, 'codex');
  assert.equal(seeded.selection?.model, 'gpt-6.1-sol');
  assert.equal(seeded.selection?.effort, 'high');

  const invalidCard: InteractiveDispatchCard = {
    kind: 'dispatch',
    title: 'Invalid hints',
    runner: 'nonexistent-runner',
    model: 'bad model with spaces',
    effort: 'unsupported-effort',
  };
  const fallback = createSeededDispatchPicker(invalidCard, TEST_CATALOG);
  assert.equal(fallback.selection?.runner, 'claude');
  assert.equal(fallback.selection?.model, null);
  assert.equal(fallback.selection?.effort, null);

  const disallowedCustomModelCard: InteractiveDispatchCard = {
    kind: 'dispatch',
    title: 'Restricted runner',
    runner: 'codex',
    model: 'custom-unlisted-model',
    effort: 'low',
  };
  const restricted = createSeededDispatchPicker(disallowedCustomModelCard, TEST_CATALOG);
  assert.equal(restricted.selection?.runner, 'codex');
  assert.equal(restricted.selection?.model, null);
  assert.equal(restricted.selection?.effort, 'low');
});

test('nativeRunProgressQueryTarget and selectMatchingNativeTaskProgress guard stale checklists', () => {
  const run = makeRun({
    agentContexts: [
      {
        id: 'ctx-review-2',
        runId: 'run-1',
        label: 'Reviewer',
        slotId: 'slot-1',
        role: 'review',
        status: 'working',
        attemptStartedAt: '2026-12-01T10:10:00Z',
      },
    ],
  });

  const target = nativeRunProgressQueryTarget(run);
  assert.deepEqual(target?.params, { slotId: 'slot-1', runId: 'run-1' });

  const matchingResult: TaskProgressResult = {
    slotId: 'slot-1',
    role: 'review',
    contextId: 'ctx-review-2',
    structured: makeStructuredProgress({
      schemaVersion: 1,
      startedAt: '2026-12-01T10:10:05Z',
      events: [],
    }),
  } as TaskProgressResult;
  assert.ok(selectMatchingNativeTaskProgress(run, matchingResult));

  const staleTimingResult: TaskProgressResult = {
    ...matchingResult,
    structured: makeStructuredProgress({
      schemaVersion: 1,
      startedAt: '2026-12-01T10:09:00Z',
      events: [],
    }),
  } as TaskProgressResult;
  assert.equal(selectMatchingNativeTaskProgress(run, staleTimingResult), null);

  const wrongRoleResult: TaskProgressResult = {
    ...matchingResult,
    role: 'review-fix',
  } as TaskProgressResult;
  assert.equal(selectMatchingNativeTaskProgress(run, wrongRoleResult), null);
});

test('buildNativeRunProgressModel projects steps, labels, and checklist items for both surfaces', () => {
  const run = makeRun();
  const progress = makeStructuredProgress();

  const companionStyle = buildNativeRunProgressModel(run, progress, { stepLabelPrefix: 'Step' });
  assert.equal(companionStyle?.activeStepLabel, 'Step 2/2: review');
  assert.equal(companionStyle?.checklistItems.length, 2);
  assert.equal(companionStyle?.checklistItems[1]?.subtaskLabel, '1/2 Unit tests');

  const collapsedCcStyle = buildNativeRunProgressModel(run, progress, {
    includeItems: false,
    stepLabelPrefix: 'step',
  });
  assert.equal(collapsedCcStyle?.activeStepLabel, 'step 2/2: review');
  assert.deepEqual(collapsedCcStyle?.checklistItems, []);
  assert.equal(collapsedCcStyle?.progressSummary?.percent, 50);
});

test('a run queued for a busy slot is labelled Queued in the native run strip', () => {
  const decisions: RunListRow['decisions'] = [
    {
      id: 'd-1',
      type: 'engine_no_suitable_slot',
      title: 'Waiting',
      description: '',
      actions: [],
      createdAt: '2026-12-01T10:00:00Z',
      payload: {
        kind: 'slot_picker',
        project: 'fixture',
        candidates: [],
        reason: 'no_free_slots',
        queue: { slots: [{ slotId: 'q-1' }], total: 1 },
      },
    },
  ];
  const label = (status: RunListRow['status']) =>
    buildNativeRunProgressModel(makeRun({ status, decisions }), null)?.statusLabel;
  assert.equal(label('slot-finding'), 'Queued');
  assert.equal(label('blocked'), 'Blocked');
});
