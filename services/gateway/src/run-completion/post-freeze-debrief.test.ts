import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { mock, test, type TestContext } from 'node:test';

const ANSWER = Array.from({ length: 7 }, (_, i) => `## ${i + 1}. Dimension\nNone observed.`).join(
  '\n\n',
);
// The provider call is replaced, so no test reaches a model.
let answer: (prompt: string) => Promise<string> = async () => ANSWER;
const { captureHelperAttempt } = await import('../runtime/agent-usage-context.js');
const cli = await import('../host-services/claude-read-only.js');
mock.module('../host-services/claude-read-only.js', {
  namedExports: {
    ...cli,
    // Usage is captured as in the real call, so a debrief that reaches the run's recorder shows.
    callClaudeReadOnly: ({ prompt }: { prompt: string }) =>
      captureHelperAttempt(
        { runner: 'claude', model: 'opus', source: 'provider-response' },
        async () => ({
          text: await answer(prompt),
          usage: { provider: 'cli:claude', model: 'claude-opus-5-6', durationMs: 1 },
        }),
      ),
  },
});
let slot: Record<string, unknown> | null = null;
let readSlot = async () => slot;
const core = await import('../core/index.js');
mock.module('../core/index.js', {
  namedExports: { ...core, readSlotRow: () => readSlot() },
});

let slotCommitted: () => void = () => assert.fail('nothing waits for a slot');
const state = await import('../core/state.js');
mock.module('../core/state.js', {
  namedExports: {
    ...state,
    onStatusCommit: (listener: () => void) => {
      slotCommitted = listener;
    },
  },
});

const { finalizeEvalResultPackageForRun, readResultPackageManifest } =
  await import('../evals/package-store.js');
const { startRun } = await import('../run-engine/orchestrator.js');
const { withRunSessionUsageContext } = await import('../runtime/run-session-usage-context.js');
const { getRun, updateRun } = await import('../runs/store.js');
const { requestPostFreezeDebrief, resumePostFreezeDebriefs, runPostFreezeDebrief } =
  await import('./post-freeze-debrief.js');
const { runGrade } = await import('../methods/run/grade.js');
const { runGradeExternalRecord } = await import('../methods/run/traces.js');
const { externalGradesFile } = await import('./external-grades.js');
const { frozenTrial } = await import('./post-freeze-debrief.test-support.js');

const experimentOf = (runId: string) => getRun(runId)!.engineState!.evalExperiment!;

test('the engine debriefs an opted-in trial only after it is terminal and graded', async (t) => {
  const { run, interviews } = await frozenTrial(t, { postFreezeDebrief: true });
  const seen: { status: string; packageStatus: string; prompt: string }[] = [];
  let answered!: () => void;
  const asked = new Promise<void>((resolve) => (answered = resolve));
  answer = async (prompt) => {
    seen.push({
      status: getRun(run.id)!.status,
      packageStatus: (await readResultPackageManifest(experimentOf(run.id).packagePath)).status,
      prompt,
    });
    answered();
    return ANSWER;
  };
  await finalizeEvalResultPackageForRun(getRun(run.id)!);
  await startRun(run.id);
  await asked;
  await requestPostFreezeDebrief(run.id);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].status, 'done');
  assert.equal(seen[0].packageStatus, 'final');
  assert.match(seen[0].prompt, /EPERM: can't create temp file/u);
  assert.equal((await interviews()).length, 1);
});

test('a trial that did not opt in is never debriefed', async (t) => {
  const { run, interviews } = await frozenTrial(t);
  answer = async () => assert.fail('no debrief was asked for');
  await finalizeEvalResultPackageForRun(getRun(run.id)!);
  await startRun(run.id);
  assert.deepEqual(await runPostFreezeDebrief(run.id), {
    status: 'skipped',
    reason: 'the trial did not ask for a debrief',
  });
  assert.deepEqual(await interviews(), []);
});

test('each unmet condition holds the debrief, then it records once and changes nothing else', async (t) => {
  const { run, interviews } = await frozenTrial(t, {
    slotId: 'slot-1',
    postFreezeDebrief: true,
    review: {},
  });
  let calls = 0;
  answer = async (prompt) => {
    calls += 1;
    assert.match(prompt, /Worker learnings\n+## Frozen patch/u);
    assert.doesNotMatch(prompt, /Judge learnings/u);
    return ANSWER;
  };
  const held = async (reason: RegExp) => {
    const result = await runPostFreezeDebrief(run.id);
    assert.equal(result.status, 'skipped');
    assert.match(result.status === 'skipped' ? result.reason : '', reason);
    assert.equal(calls, 0);
  };
  slot = { current_run_id: null, handoff_run_id: null };
  await held(/still completing/u);
  const experiment = experimentOf(run.id);
  const engineState = getRun(run.id)!.engineState;
  updateRun(run.id, {
    status: 'done',
    completedAt: new Date().toISOString(),
    engineState: {
      ...engineState,
      evalExperiment: { ...experiment, blind: { ...experiment.blind!, firstOutput: undefined } },
    },
  });
  await held(/no frozen first output/u);
  updateRun(run.id, { engineState });
  await assert.rejects(finalizeEvalResultPackageForRun(getRun(run.id)!), /no completed verdict/u);
  await held(/not graded/u);
  updateRun(run.id, {
    steps: getRun(run.id)!.steps.map((step) =>
      step.name === 'review' ? { ...step, outputs: { verdict: 'pass', retryCount: 0 } } : step,
    ),
  });
  await finalizeEvalResultPackageForRun(getRun(run.id)!);
  for (const row of [
    { current_run_id: run.id, handoff_run_id: null },
    { current_run_id: null, handoff_run_id: null, cleanup_run_id: run.id },
    { current_run_id: 'next', handoff_run_id: run.id },
  ]) {
    slot = row;
    assert.deepEqual(await runPostFreezeDebrief(run.id), { status: 'waiting', slotId: 'slot-1' });
  }
  assert.equal(calls, 0);
  slot = { current_run_id: 'next', handoff_run_id: null };
  // The judge rewrites this path after the freeze.
  const learnings = path.join(path.dirname(run.taskFile!), 'artifacts/learnings.md');
  await writeFile(learnings, 'Judge learnings\n');

  const files = [experiment.packagePath, experiment.blind!.firstOutput!.diffPath];
  const before = await Promise.all(files.map((file) => readFile(file, 'utf8')));
  const runBefore = structuredClone(getRun(run.id));
  assert.deepEqual(await runPostFreezeDebrief(run.id), {
    status: 'recorded',
    file: '001-debrief.md',
  });
  assert.deepEqual(await Promise.all(files.map((file) => readFile(file, 'utf8'))), before);
  assert.deepEqual(getRun(run.id), runBefore);
  assert.equal(runBefore!.metrics.nudgeCount, 0);
  const [record] = await interviews();
  assert.match(record, /^001-debrief\.md\n---\n/u);
  assert.match(record, /^model: claude-opus-5-6$/mu);
  assert.match(record, /^sourceDigestBytes: [1-9]\d*$/mu);
  assert.match(record, /^truncated: false$/mu);
  assert.match(record, /## 7\. Dimension/u);
  assert.deepEqual(await runPostFreezeDebrief(run.id), {
    status: 'skipped',
    reason: 'its debrief was already attempted',
  });
  assert.equal(calls, 1);
});

async function endedTrial(t: TestContext, slotId?: string, review?: Record<string, unknown>) {
  const trial = await frozenTrial(t, { postFreezeDebrief: true, slotId, review });
  updateRun(trial.run.id, { status: 'done', completedAt: new Date().toISOString() });
  await finalizeEvalResultPackageForRun(getRun(trial.run.id)!);
  return trial;
}

test('a debrief held by its slot starts when the slot is released, without a restart', async (t) => {
  answer = async () => ANSWER;
  slot = { current_run_id: null, handoff_run_id: null, cleanup_run_id: 'pending' };
  const { run, interviews } = await endedTrial(t, 'slot-1');
  slot = { ...slot, cleanup_run_id: run.id };
  await requestPostFreezeDebrief(run.id);
  slotCommitted();
  await new Promise(setImmediate);
  await requestPostFreezeDebrief('unknown-run');
  assert.deepEqual(await interviews(), []);
  slot = { current_run_id: null, handoff_run_id: null };
  slotCommitted();
  await new Promise(setImmediate);
  await requestPostFreezeDebrief('unknown-run');
  assert.equal((await interviews()).length, 1);
});

test('a debrief started by an operator request does not write its usage to the run', async (t) => {
  answer = async () => ANSWER;
  const { run, interviews } = await endedTrial(t);
  const before = structuredClone(getRun(run.id));
  await withRunSessionUsageContext(run.id, 'run.complete', () => requestPostFreezeDebrief(run.id));
  assert.equal((await interviews()).length, 1);
  assert.deepEqual(getRun(run.id), before);
});

test('an answer for a trial reopened meanwhile is discarded, and the next end is debriefed', async (t) => {
  const { run, interviews } = await endedTrial(t);
  const { engineState } = getRun(run.id)!;
  answer = async () => {
    updateRun(run.id, { engineState: { ...engineState, generation: 9 } });
    return ANSWER;
  };
  assert.deepEqual(await runPostFreezeDebrief(run.id), {
    status: 'skipped',
    reason: 'the trial was reopened',
  });
  assert.deepEqual(await interviews(), []);
  answer = async () => ANSWER;
  assert.equal((await runPostFreezeDebrief(run.id)).status, 'recorded');
});

for (const fails of [false, true])
  test(`a replay that ends during a call that ${fails ? 'fails' : 'answers'} gets its own debrief`, async (t) => {
    const { run, interviews } = await endedTrial(t);
    const { engineState } = getRun(run.id)!;
    let calls = 0;
    let replayed: Promise<void> | undefined;
    answer = async () => {
      calls += 1;
      if (calls === 1) {
        updateRun(run.id, { engineState: { ...engineState, generation: 9 } });
        replayed = requestPostFreezeDebrief(run.id);
        if (fails) throw new Error('timed out');
      }
      return `${ANSWER}\nCall ${calls}`;
    };
    await requestPostFreezeDebrief(run.id);
    await replayed;
    const records = await interviews();
    assert.equal(records.length, 1);
    assert.match(records[0], /Call 2/u);
  });

test('a slot that cannot be read keeps its debrief waiting and the queue running', async (t) => {
  answer = async () => ANSWER;
  slot = { current_run_id: null, handoff_run_id: null, cleanup_run_id: 'pending' };
  const held = await endedTrial(t, 'slot-1');
  const next = await endedTrial(t);
  slot = { ...slot, cleanup_run_id: held.run.id };
  const errors = t.mock.method(console, 'error', () => {});
  let reads = 0;
  readSlot = async () => {
    reads += 1;
    if (reads === 2) throw new Error('status file unreadable');
    return slot;
  };
  t.after(() => (readSlot = async () => slot));
  await requestPostFreezeDebrief(held.run.id);
  assert.match(String(errors.mock.calls[0]?.arguments[0]), /slot check failed/u);
  await requestPostFreezeDebrief(next.run.id);
  assert.equal((await next.interviews()).length, 1);
  slot = { current_run_id: null, handoff_run_id: null };
  slotCommitted();
  await new Promise(setImmediate);
  await requestPostFreezeDebrief('unknown-run');
  assert.equal((await held.interviews()).length, 1);
});

test('a read failure before the call does not use up the attempt', async (t) => {
  slot = { current_run_id: null, handoff_run_id: null };
  const { run, interviews } = await endedTrial(t, 'slot-1');
  answer = async () => ANSWER;
  let reads = 0;
  readSlot = async () => {
    reads += 1;
    if (reads === 2) throw new Error('status file unreadable');
    return slot;
  };
  t.after(() => (readSlot = async () => slot));
  await assert.rejects(runPostFreezeDebrief(run.id), /status file unreadable/u);
  assert.equal((await runPostFreezeDebrief(run.id)).status, 'recorded');
  assert.equal((await interviews()).length, 1);
});

for (const by of ['person', 'external grader'])
  test(`a trial without a judge is debriefed once a ${by} grades it`, async (t) => {
    const { run, interviews } = await endedTrial(t, undefined, {
      skipped: true,
      reason: 'disabled-for-project',
      retryCount: 0,
    });
    let answered!: () => void;
    const asked = new Promise<void>((resolve) => (answered = resolve));
    let calls = 0;
    answer = async () => {
      calls += 1;
      answered();
      return ANSWER;
    };
    const grades = externalGradesFile(run.id);
    await mkdir(path.dirname(grades), { recursive: true });
    const stamp = { gradedAt: 'now', recordedAt: 'now' };
    const offScale = {
      source: 'wave',
      grader: 'lead',
      scale: ['match'],
      verdict: 'other',
      ...stamp,
    };
    for (const partial of [
      '',
      '{"verdict":"match"}\n',
      `${JSON.stringify(offScale)}\n`,
      '{"verdict":"mat',
    ]) {
      await writeFile(grades, partial);
      await requestPostFreezeDebrief(run.id);
      assert.equal(calls, 0);
    }
    if (by === 'person')
      runGrade(
        {
          runId: run.id,
          grade: { recipe_semantic: 'good', reasoning: 'ok', graded_by: 'lead', graded_at: 'now' },
        },
        () => {},
      );
    else
      await runGradeExternalRecord(
        { runId: run.id, source: 'wave', grader: 'lead', scale: ['match'], verdict: 'match' },
        { id: 'test' },
      );
    await asked;
    await requestPostFreezeDebrief('unknown-run');
    assert.equal(calls, 1);
    assert.equal((await interviews()).length, 1);
  });

test('worker learnings removed after the freeze are left out', async (t) => {
  const { run } = await endedTrial(t);
  await rm(path.join(path.dirname(run.taskFile!), 'artifacts/eval-worker-evidence/learnings.md'));
  let prompt = '';
  answer = async (sent) => {
    prompt = sent;
    return ANSWER;
  };
  assert.equal((await runPostFreezeDebrief(run.id)).status, 'recorded');
  assert.match(prompt, /## Worker learnings\n\(none retained\)/u);
});

test('a long answer keeps all seven sections and an incomplete one is refused', async (t) => {
  const long = await endedTrial(t);
  answer = async () =>
    ANSWER.replace('## 7.', `### 7. Aside\n${'error line\n'.repeat(9_000)}\n## 7.`);
  assert.equal((await runPostFreezeDebrief(long.run.id)).status, 'recorded');
  const [stored] = await long.interviews();
  assert.match(stored, /\[DEBRIEF TRUNCATED: \d+ chars omitted\]/u);
  assert.match(stored, /^## 7\. Dimension\nNone observed\.$/mu);
  const partial = await endedTrial(t);
  answer = async () => ANSWER.replace('## 7.', 'Seven');
  await assert.rejects(runPostFreezeDebrief(partial.run.id), /no section 7 in its place/u);
  assert.deepEqual(await partial.interviews(), []);
});

test('a failed debrief is logged, leaves the trial as it was and is not paid for again', async (t) => {
  const { run, interviews } = await endedTrial(t);
  const { packagePath } = experimentOf(run.id);
  const before = [structuredClone(getRun(run.id)), await readFile(packagePath, 'utf8')];
  const errors = t.mock.method(console, 'error', () => {});
  let calls = 0;
  answer = async () => {
    calls += 1;
    throw new Error('usage limit reached');
  };
  await requestPostFreezeDebrief(run.id);
  assert.match(String(errors.mock.calls[0]?.arguments[0]), /failed: usage limit reached/u);
  assert.deepEqual([getRun(run.id), await readFile(packagePath, 'utf8')], before);
  resumePostFreezeDebriefs();
  await requestPostFreezeDebrief('unknown-run');
  assert.equal(calls, 1);
  assert.deepEqual(await interviews(), []);
});

test('a start resumes a recent debrief that never reached its provider call', async (t) => {
  const { run, interviews } = await endedTrial(t);
  answer = async () => ANSWER;
  resumePostFreezeDebriefs(Date.now() + 25 * 60 * 60 * 1000);
  await requestPostFreezeDebrief('unknown-run');
  assert.deepEqual(await interviews(), [], 'a trial older than a day is left alone');
  resumePostFreezeDebriefs();
  await requestPostFreezeDebrief(run.id);
  assert.equal((await interviews()).length, 1);
});
