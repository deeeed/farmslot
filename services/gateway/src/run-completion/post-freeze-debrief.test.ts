import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mock, test } from 'node:test';

const ANSWER = Array.from({ length: 7 }, (_, i) => `## ${i + 1}. Dimension\nNone observed.`).join(
  '\n\n',
);
// The provider call is replaced, so no test reaches a model.
let answer: (prompt: string) => Promise<string> = async () => ANSWER;
const cli = await import('../host-services/claude-read-only.js');
mock.module('../host-services/claude-read-only.js', {
  namedExports: {
    ...cli,
    callClaudeReadOnly: async ({ prompt }: { prompt: string }) => ({
      text: await answer(prompt),
      usage: { provider: 'cli:claude', model: 'claude-opus-5-6' },
    }),
  },
});
let slot: Record<string, unknown> | null = null;
const core = await import('../core/index.js');
mock.module('../core/index.js', {
  namedExports: { ...core, readSlotRow: async () => slot },
});

const { finalizeEvalResultPackageForRun, readResultPackageManifest } =
  await import('../evals/package-store.js');
const { startRun } = await import('../run-engine/orchestrator.js');
const { getRun, updateRun } = await import('../runs/store.js');
const { requestPostFreezeDebrief, resumePostFreezeDebriefs, runPostFreezeDebrief } =
  await import('./post-freeze-debrief.js');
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
  const { run, interviews } = await frozenTrial(t, { slotId: 'slot-1', postFreezeDebrief: true });
  let calls = 0;
  answer = async () => {
    calls += 1;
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
  slot = { current_run_id: run.id, handoff_run_id: null };
  await held(/not released/u);
  slot = { current_run_id: 'next', handoff_run_id: run.id };
  await held(/not released/u);
  slot = { current_run_id: 'next', handoff_run_id: null };
  await held(/not graded/u);
  await finalizeEvalResultPackageForRun(getRun(run.id)!);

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
  assert.match(record, /^missingDimensions: \[\]$/mu);
  assert.match(record, /## 7\. Dimension/u);
  assert.deepEqual(await runPostFreezeDebrief(run.id), {
    status: 'skipped',
    reason: 'a debrief is already recorded',
  });
  assert.equal(calls, 1);
});

test('a failed debrief is logged, leaves the trial as it was and is retried at the next start', async (t) => {
  const { run, interviews } = await frozenTrial(t, { postFreezeDebrief: true });
  updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
  await finalizeEvalResultPackageForRun(getRun(run.id)!);
  const { packagePath } = experimentOf(run.id);
  const before = [structuredClone(getRun(run.id)), await readFile(packagePath, 'utf8')];
  const errors = t.mock.method(console, 'error', () => {});
  answer = async () => {
    throw new Error('usage limit reached');
  };
  await requestPostFreezeDebrief(run.id);
  assert.match(String(errors.mock.calls[0]?.arguments[0]), /failed: usage limit reached/u);
  assert.deepEqual([getRun(run.id), await readFile(packagePath, 'utf8')], before);
  assert.deepEqual(await interviews(), []);
  answer = async () => ANSWER;
  resumePostFreezeDebriefs(Date.now() + 25 * 60 * 60 * 1000);
  await requestPostFreezeDebrief('unknown-run');
  assert.deepEqual(await interviews(), [], 'a trial older than a day is left alone');
  resumePostFreezeDebriefs();
  await requestPostFreezeDebrief(run.id);
  assert.equal((await interviews()).length, 1);
});
