// A run watch wakes its session when the run starts waiting for a person, not only when it ends.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import {
  normalizeNativeSessionWatchCreate,
  type ResultDecisionPayload,
  type RunDecision,
  SLOT_PICKER_DECISION_TYPE,
} from '@farmslot/protocol';

import { deleteTestRunIfPresent, makeRun } from '../run-engine/test-fixtures.js';
import { createRun, getRun, updateRun } from '../runs/store.js';
import { observeRun, runTransition } from '../runs/store/run-observers.js';

import { runReason } from './session-watch-triggers.js';
import { SessionWatchEngine } from './session-watches.js';
import { SessionWatchStore } from './session-watches-store.js';

const root = mkdtempSync(path.join(tmpdir(), 'session-watch-decisions-'));
after(() => rmSync(root, { recursive: true, force: true }));
const SESSION = '11111111-2222-4333-8444-555555555555';
const ALICE = 'principal-alice';

function input(watch: unknown) {
  const parsed = normalizeNativeSessionWatchCreate({ sessionId: SESSION, watch }, Date.now());
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.error);
  return parsed.value;
}

const BLOCKING: RunDecision = {
  id: 'handoff',
  type: 'monitor_interactive_handoff',
  title: 'Run abc — interactive handoff',
  description: '',
  actions: [],
  createdAt: '2026-12-21T00:00:00.000Z',
};
const BACKGROUND: RunDecision[] = [
  { ...BLOCKING, id: 'retro', type: 'retrospective' },
  { ...BLOCKING, id: 'improvement', type: 'improvement' },
  { ...BLOCKING, id: 'learnings', type: 'engine_learnings_draft' },
];
const OUTPUT_REVIEW: RunDecision = {
  ...BLOCKING,
  id: 'output-review',
  type: 'engine_output_review',
  payload: { kind: 'output-review', manifestDigest: 'digest', reportPath: 'report.md' },
};
const RESULT_PAYLOAD: ResultDecisionPayload = {
  kind: 'result-decision',
  stoppedAt: 'complete',
  reason: 'refused',
  delivered: { headSha: 'a'.repeat(40) },
  findingsDigest: 'digest',
  actions: [],
};

test('a real store write that raises a blocking decision wakes a default run watch exactly once', async (t) => {
  const run = createRun({ flowType: 'dev', project: 'demo', ticketOrPr: 'WATCH-DECISION' });
  t.after(() => deleteTestRunIfPresent(run.id));
  updateRun(run.id, { status: 'monitoring', decisions: BACKGROUND });
  const sent: string[] = [];
  const engine = new SessionWatchEngine(
    new SessionWatchStore(path.join(root, 'watches.json')),
    {
      now: () => Date.now(),
      publish: () => {},
      readRun: async (id) => runTransition(getRun(id)!),
      readPr: async () => undefined,
      sendWake: async (_owner, { commandId, text }) => {
        sent.push(text);
        return { commandId, queued: true, submitted: false, state: 'pending' };
      },
    },
    { observeRun },
  );
  t.after(() => engine.stop());
  const terminalOnly = ['done', 'failed', 'cancelled', 'archived'];
  await engine.create(ALICE, input({ kind: 'run', runId: run.id }));
  await engine.create(ALICE, input({ kind: 'run', runId: run.id, states: terminalOnly }));
  const settle = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    await engine.settled();
  };
  await settle();
  const resolved = { ...BLOCKING, resolvedAt: BLOCKING.createdAt, resolvedAction: 'continue' };
  updateRun(run.id, { status: 'monitoring', decisions: [...BACKGROUND, resolved] });
  await settle();
  assert.equal(sent.length, 0, 'background and resolved decisions wake nobody');

  updateRun(run.id, { decisions: [...BACKGROUND, resolved, { ...BLOCKING, id: 'second' }] });
  updateRun(run.id, { summary: 'still waiting' });
  await settle();
  await engine.sweep();
  await settle();
  assert.equal(sent.length, 1, 'one-shot: later writes and sweeps never refire');
  assert.match(
    sent[0]!,
    /^\[watch:run\] run \S+ needs a decision: monitor_interactive_handoff "Run abc — interactive handoff"/u,
  );
  const states = engine.list(ALICE, 'local', SESSION, true).map((watch) => watch.state);
  assert.deepEqual(states.sort(), ['active', 'fired'], 'a terminal-only watch keeps waiting');

  updateRun(run.id, { status: 'cancelled', completedAt: '2026-12-21T00:01:00.000Z' });
  await settle();
  assert.equal(sent.length, 2);
  assert.match(sent[1]!, /reached cancelled/u, 'an ended run is not a decision wake');
});

test('a queued slot wait and an archived run ask nobody', () => {
  const run = makeRun({ status: 'slot-finding', decisions: [BLOCKING] });
  assert.equal(runTransition(run).pendingDecision?.type, BLOCKING.type);
  const queue = { total: 1, slots: [{ slotId: 'slot-1' }] };
  const queueWait = Object.assign(
    { ...BLOCKING },
    { type: SLOT_PICKER_DECISION_TYPE, payload: { queue } },
  );
  assert.equal(
    runTransition({ ...run, decisions: [queueWait] }).pendingDecision,
    undefined,
    'a queued slot wait offers actions but needs none',
  );
  assert.equal(runTransition(run, true).pendingDecision, undefined);
  assert.equal(runTransition({ ...run, status: 'failed' }).pendingDecision, undefined);
});

test('needs-decision waits until the engine hands its own hold to a person', () => {
  const spec = { kind: 'run' as const, runId: 'r', states: ['needs-decision' as const] };
  const held = makeRun({
    status: 'needs-decision',
    steps: [
      { name: 'complete', status: 'failed', outputs: { gatePrerequisiteRefusal: { reasons: [] } } },
    ],
    engineState: { staleReceiptHold: {}, staleReceiptSendBack: { decisionId: 'x', sentAt: '' } },
  });
  assert.equal(runReason(spec, runTransition(held)), undefined);
  const answered: RunDecision = {
    ...BLOCKING,
    type: 'engine_result_decision',
    payload: RESULT_PAYLOAD,
    resolvedAt: BLOCKING.createdAt,
    resolvedAction: 'send-back',
  };
  const sentBack = { ...held, engineState: {}, decisions: [OUTPUT_REVIEW, answered] };
  assert.equal(runReason(spec, runTransition(sentBack)), undefined, 'a person already answered');
  const heldAgain = {
    ...sentBack,
    decisions: [OUTPUT_REVIEW, answered, { ...answered, resolvedAt: undefined }],
  };
  assert.match(runReason(spec, runTransition(heldAgain)) ?? '', /needs a decision: engine_result/u);
  const handedOver = { ...held, engineState: {} };
  assert.match(runReason(spec, runTransition(handedOver)) ?? '', /reached needs-decision/u);
});
