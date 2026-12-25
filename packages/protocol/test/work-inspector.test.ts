import assert from 'node:assert/strict';
import { test } from 'node:test';

import { resourceQuery } from '../src/client-cache/registry.js';
import {
  type NativeSessionEvent,
  type NativeSessionObservableWork,
  nativeSessionObservableWorkView,
  type NativeSessionWorkDetail,
  normalizeNativeSessionObservableWork,
  WORK_PANEL_FIELD,
} from '../src/index.js';
import {
  accumulateNativeSessionAnalytics,
  deriveNativeSessionAnalytics,
  heldWorkDetail,
  largeJournalLabel,
  workAskOutcome,
  workDetailProblem,
  workGitView,
  workInspectorHeader,
  workProofPill,
  workProofView,
  workReadParams,
  workStepCards,
  workTabs,
  workTelemetry,
} from '../src/native-session-models/index.js';
import { Methods } from '../src/rpc/registry.js';

const HEAD = 'a1b2c3d4e5f6';
const now = Date.parse('2026-01-01T01:00:00.000Z');
const work: NativeSessionObservableWork = {
  id: '5'.repeat(32),
  title: 'Ship the inspector',
  state: 'running',
  done: 1,
  total: 3,
  currentStep: 'Build',
  steps: [
    { id: 's1', title: 'Plan', status: 'done' },
    { id: 's2', title: 'Build', status: 'in_progress' },
    { id: 's3', title: 'Test', status: 'pending' },
  ],
  verifiedPass: true,
  freshness: 'verified',
  headSha: HEAD,
  updatedAt: 1,
  seq: 4,
};
const detail: NativeSessionWorkDetail = {
  summary: work,
  steps: [
    {
      ...work.steps![0]!,
      note: 'Agreed',
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:12:00.000Z',
      files: ['a.ts', 'b.ts'],
    },
    { ...work.steps![1]!, startedAt: '2026-01-01T00:59:18.000Z' },
    work.steps![2]!,
  ],
  asks: [],
  proof: {
    digest: `sha256:${'5d'.repeat(32)}`,
    headSha: `${HEAD}${'0'.repeat(28)}`,
    byteIntegrity: 'verified',
    targetMatch: 'match',
    executionOutcome: 'passed',
    reasons: [],
    checks: [
      { name: 'unit', status: 'pass' },
      { name: 'lint', status: 'fail', detail: 'exit code 1' },
    ],
    breakPaths: { caught: 2, total: 3 },
    reviewVerdict: 'approved',
  },
  git: {
    branch: 'feat/x',
    headSha: `${HEAD}${'0'.repeat(28)}`,
    base: 'origin/main',
    ahead: 1,
    diffstat: { added: 30, deleted: 10, files: 4 },
    dirtyFiles: [],
    dirtyCount: 0,
    signature: { kind: 'ssh', status: 'present' },
  },
};

test('a row summary carries freshness, and refuses one that contradicts its pass', () => {
  assert.deepEqual(normalizeNativeSessionObservableWork(work), work);
  const stale = { ...work, verifiedPass: false, freshness: 'stale' };
  assert.deepEqual(normalizeNativeSessionObservableWork(stale), stale);
  for (const bad of [
    { ...work, freshness: 'stale' },
    { ...stale, freshness: 'verified' },
    { ...work, freshness: 'fresh' },
    { ...work, headSha: 'abc' },
    { ...work, seq: 0 },
    { ...work, seq: '4' },
  ])
    assert.equal(normalizeNativeSessionObservableWork(bad), undefined);
  // A summary from a node that knows neither field reads as before.
  const { freshness: _f, headSha: _h, ...older } = work;
  assert.deepEqual(normalizeNativeSessionObservableWork(older), older);
  assert.deepEqual(workProofPill(older), { label: 'Verified', tone: 'ok' });
});

test('a row names the step to do, not the unit again, and draws one segment per step', () => {
  const view = nativeSessionObservableWorkView(work);
  assert.deepEqual([view.label, view.segments], ['Build', ['done', 'in_progress', 'pending']]);
  const idle = nativeSessionObservableWorkView({
    ...work,
    done: 0,
    total: 1,
    currentStep: undefined,
    steps: [{ id: 's1', title: 'Plan', status: 'pending' }],
  });
  assert.equal(idle.label, 'Next: Plan');
  const counted = { ...work, steps: undefined, currentStep: undefined };
  assert.deepEqual(nativeSessionObservableWorkView(counted).segments, [
    'done',
    'in_progress',
    'pending',
  ]);
  assert.equal(nativeSessionObservableWorkView({ ...counted, total: 21 }).segments, undefined);
  assert.equal(
    nativeSessionObservableWorkView({ ...work, verifiedPass: false, freshness: 'stale' }).stale,
    true,
  );
});

test('the header binds Verified to a commit and keeps the open question', () => {
  const header = workInspectorHeader(work, detail, 'macwork');
  assert.deepEqual(
    [header.proof?.label, header.place, header.progressText, header.openAsk],
    ['Verified @ a1b2c3d', 'macwork · feat/x', '1/3 steps', undefined],
  );
  const blocked = { ...work, state: 'blocked' as const, ask: { text: 'Ship?' } };
  assert.equal(workInspectorHeader(blocked, undefined, 'n').openAsk?.prompt, 'Ship?');
  assert.deepEqual(
    workTabs(blocked, detail, 2).map(({ count }) => count),
    ['1/3', '1/2', '2', '!'],
  );
});

test('a detail read before the row moved lends it neither its judgement nor its question', () => {
  const asked = {
    ...detail,
    asks: [{ id: 'q4', status: 'open' as const, prompt: 'Old?', options: [], at: '' }],
  };
  const proof = detail.proof!;
  const verdict = (row: NativeSessionObservableWork, held: NativeSessionWorkDetail) => {
    const { binding, nodeChecks, reported } = workProofView(row, held, proof);
    return [binding.title, nodeChecks.length, reported.length];
  };
  assert.deepEqual(verdict(work, detail), ['Verified @ a1b2c3d', 3, 4]);
  assert.equal(workInspectorHeader(work, heldWorkDetail(work, asked), 'n').openAsk?.prompt, 'Old?');
  // The same clock reading, another commit, and the other way round: a row still behind its detail.
  for (const [row, held] of [
    [{ ...work, seq: 5 }, asked],
    [{ ...work, headSha: 'b'.repeat(12) }, asked],
    [{ ...work, verifiedPass: false, freshness: 'stale' as const }, asked],
    [work, { ...asked, summary: { ...work, seq: 5 } }],
  ] as const) {
    assert.deepEqual(verdict(row, held), ['Updating', 0, 4]);
    const shown = heldWorkDetail(row, held);
    assert.equal(shown?.asks.length, 0);
    assert.equal(workInspectorHeader(row, shown, 'n').openAsk, undefined);
  }
  assert.equal(heldWorkDetail({ ...work, id: '6'.repeat(32) }, detail), undefined);
  assert.equal(heldWorkDetail(work, null), undefined);
  // The step under way is the row's, with what is known of it.
  const [first, second] = workStepCards(
    { ...work, steps: [work.steps![0]!, { ...work.steps![1]!, status: 'done' }] },
    detail,
    now,
  );
  assert.deepEqual([first?.note, second?.status], ['Agreed', 'done']);
});

test('step cards show what each step kept, and an older node still lists the steps', () => {
  const cards = workStepCards(work, detail, now);
  assert.deepEqual(
    cards.map(({ caption, duration, expandable }) => [caption, duration, expandable]),
    [
      ['Done · 2 files', '12m', true],
      ['In progress', '42s', true],
      ['Pending', '', false],
    ],
  );
  assert.deepEqual(
    workStepCards(work, undefined, now).map(({ title, expandable }) => [title, expandable]),
    [
      ['Plan', false],
      ['Build', false],
      ['Test', false],
    ],
  );
});

test('the proof tab keeps what the node checked apart from what the agent reported', () => {
  const view = workProofView(work, detail, detail.proof!);
  assert.equal(view.binding.title, 'Verified @ a1b2c3d');
  assert.deepEqual(
    view.nodeChecks.map(({ tone }) => tone),
    ['ok', 'ok', 'ok'],
  );
  assert.deepEqual(
    view.reported.map(({ label, value, tone }) => [label, value, tone]),
    [
      ['unit', 'Pass', 'ok'],
      ['lint', 'Fail · exit code 1', 'fail'],
      ['Break paths', '2/3 caught', 'fail'],
      ['Review', 'Approved', 'ok'],
    ],
  );
  const moved = {
    ...work,
    verifiedPass: false,
    freshness: 'stale' as const,
    headSha: 'f'.repeat(12),
  };
  const stale = workProofView(
    moved,
    { ...detail, summary: moved },
    { ...detail.proof!, targetMatch: 'mismatch' },
  );
  assert.equal(stale.binding.title, 'Stale');
  assert.match(stale.binding.text, /@ a1b2c3d, but HEAD is fffffff now/);
});

test('git facts and answers are worded once', () => {
  const view = workGitView(detail.git!);
  assert.deepEqual(
    [view.signature.label, view.ahead, view.diff?.addedPercent, view.dirty],
    ['SSH signed · key not checked', '1 commit ahead of origin/main', 75, 'Working tree clean'],
  );
  const file = { path: 'src/a.ts', status: '??' };
  assert.equal(workGitView(detail.git!, { files: [file] }).dirty, '1 uncommitted file');
  const earlier = { ...detail.git!, dirtyCount: 3 };
  assert.equal(workGitView(earlier, { files: [] }).dirty, 'Working tree clean');
  const ask = {
    id: 'q1',
    status: 'open' as const,
    prompt: 'Ship?',
    options: [{ key: 'y', label: 'Yes' }],
    at: '',
  };
  assert.equal(workAskOutcome(ask), 'Waiting for an answer');
  assert.match(workAskOutcome({ ...ask, reply: 'y' }), /^Answered: Yes/);
  assert.equal(workAskOutcome({ ...ask, status: 'resolved', chosen: 'y' }), 'Chose: Yes');
  assert.match(workAskOutcome({ ...ask, status: 'resolved' }), /without an accepted answer/);
});

test('telemetry shows known numbers only, and a journal over 512 MB is large', () => {
  const event = (sequence: number, type: NativeSessionEvent['type']): NativeSessionEvent => ({
    sessionId: 's',
    sequence,
    type,
    at: '2026-01-01T00:00:00.000Z',
  });
  const events = [event(1, 'tool.started'), event(2, 'tool.completed'), event(3, 'tool.started')];
  assert.equal(accumulateNativeSessionAnalytics(events).totalToolCalls, 2);
  // Counting that begins part way through has no true total.
  const { totalToolCalls: _calls, ...seed } = accumulateNativeSessionAnalytics(events);
  assert.equal(
    accumulateNativeSessionAnalytics([event(4, 'tool.started')], seed).totalToolCalls,
    undefined,
  );
  assert.equal(deriveNativeSessionAnalytics({ events }).totalToolCalls, 2);
  const telemetry = workTelemetry({
    session: {
      startedAt: '2026-01-01T00:00:00.000Z',
      journalBytes: 630 * 1024 * 1024,
      turnCount: 7,
    },
    analytics: null,
    activeToolName: 'bash',
    now,
  });
  assert.deepEqual(
    telemetry.tiles.map(({ label, value }) => [label, value]),
    [
      ['Turns', '7'],
      ['Elapsed', '1h 0m'],
      ['Active tool', 'bash'],
    ],
  );
  assert.deepEqual(telemetry.journal, { label: '630.0 MB', large: true });
  assert.equal(largeJournalLabel(512 * 1024 * 1024), undefined);
  assert.equal(largeJournalLabel(undefined), undefined);
});

test('a detail read is keyed by what its row shows', () => {
  const session = { id: 's', executionNodeId: 'n', state: 'idle' as const, turnCount: 1 };
  const id = (value: NativeSessionObservableWork, extra = {}) =>
    resourceQuery(Methods.NATIVE_SESSION_WORK_READ, workReadParams({ ...session, ...extra }, value))
      .id;
  assert.equal(id(work), id({ ...work }));
  assert.notEqual(id(work), id({ ...work, headSha: 'f'.repeat(12) }));
  assert.notEqual(id(work), id(work, { turnCount: 2 }));
  assert.throws(() => resourceQuery(Methods.NATIVE_SESSION_WORK_READ, { sessionId: 's' }));
  assert.throws(() =>
    resourceQuery(Methods.NATIVE_SESSION_WORK_READ, {
      ...workReadParams(session, work),
      artifact: '../../etc/passwd',
    }),
  );
  assert.equal(WORK_PANEL_FIELD.read(new URLSearchParams('workPanel=proofs')), 'proofs');
  assert.equal(WORK_PANEL_FIELD.read(new URLSearchParams('workPanel=nope')), 'closed');
});

test('an older node is named as the reason details are missing', () => {
  assert.match(
    workDetailProblem('Unknown native session method', 'mini') ?? '',
    /mini runs an older/,
  );
  assert.match(workDetailProblem('timeout', 'mini') ?? '', /timeout/);
  assert.equal(workDetailProblem(undefined, 'mini'), undefined);
});
