import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { handleChecklist } from '../src/harness/commands/checklist.js';

interface SignalEvent {
  stepNumber: number;
  checkedAt: string;
  remarkedAt?: string;
}
interface Signal {
  status: string;
  attemptId?: string;
  disposition?: string;
  timestamp: string;
  checklistTiming: { events: SignalEvent[] };
}

// Run 31e59732: completion was refused and sent back, the worker repaired the
// declared proof, and then `mark complete` asked for the step again while that
// re-mark was ignored because SIGNAL.json still held the earlier `complete`.
// A step that also declares a deterministic check takes the mark script's own
// complete-signal shortcut, so both doors are exercised.
for (const deterministic of [false, true]) {
  const kind = deterministic ? 'a deterministic proof step' : 'a proof step';
  test(`a stale re-mark of ${kind} keeps the verdict and lets mark complete publish a newer one`, async (t) => {
    const task = await completedTask(t, deterministic);
    rewriteProofAfterClaim(task);
    const refused = spawnMark(task.dir, 'complete');
    assert.notEqual(refused.status, 0, 'completion refuses the stale claim');
    assert.match(refused.stderr, /mark the step again now the evidence is current/);

    let completions = 0;
    const hooks = { beforeComplete: () => (completions += 1) };
    assert.equal(await handleChecklist(['mark', task.dir, '1'], hooks), 0);
    assertVerdictKept(task);
    assert.equal(completions, 0, 'a restated claim is not a completion');

    assert.equal(await handleChecklist(['mark', task.dir, 'complete'], hooks), 0);
    const completed = task.signal();
    assert.equal(completed.status, 'complete');
    assert.equal(completed.attemptId, task.recorded.attemptId);
    // The resumed monitor consumes only a signal newer than the send-back floor.
    assert.ok(Date.parse(completed.timestamp) > Date.parse(task.recorded.timestamp));
    assert.equal(completions, 1);
    assert.equal(task.errors.mock.callCount(), 0);
  });
}

test('a worker that stops after a stale re-mark still leaves its complete verdict', async (t) => {
  const task = await completedTask(t, false);
  rewriteProofAfterClaim(task);
  assert.equal(await handleChecklist(['mark', task.dir, '1']), 0);
  assertVerdictKept(task);
});

test('a complete signal still ignores a re-mark whose declared proof is current', async (t) => {
  const task = await completedTask(t, false);
  // The proof predates its claim, as an untouched run leaves it.
  const before = new Date(task.claimed - 1000);
  utimesSync(task.proof, before, before);
  const bytes = readFileSync(task.signalPath, 'utf8');
  assert.equal(await handleChecklist(['mark', task.dir, '1']), 0);
  assert.match(String(task.logs.mock.calls.at(-1)?.arguments[0]), /ignoring non-terminal mark 1/);
  assert.equal(readFileSync(task.signalPath, 'utf8'), bytes);
});

type CompletedTask = Awaited<ReturnType<typeof completedTask>>;

// A completed task whose step 1 declares its proof at artifacts/baseline.
async function completedTask(t: TestContext, deterministic: boolean) {
  const root = mkdtempSync(path.join(tmpdir(), 'host-send-back-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // The deterministic check fingerprints the checkout around the task.
  assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: root }).status, 0);
  const dir = path.join(root, '.task');
  mkdirSync(path.join(dir, 'inputs'), { recursive: true });
  mkdirSync(path.join(dir, 'artifacts', 'baseline'), { recursive: true });
  writeFileSync(
    path.join(dir, 'CHECKLIST.md'),
    `## Steps\n- [ ] 1. Run the baseline [PROOF: artifacts/baseline]${
      deterministic ? ' [DETERMINISTIC: checks.unit]' : ''
    }\n- [ ] 2. Self-review\n`,
  );
  writeFileSync(
    path.join(dir, 'inputs', 'worker-terminal-contract.json'),
    JSON.stringify({
      schemaVersion: 1,
      flowType: 'fix-bug',
      requireSignal: true,
      commands: {
        complete: { report: 'artifacts/report.md', artifacts: ['artifacts/report.md'] },
        'no-change': { artifacts: [] },
        blocked: { artifacts: [] },
      },
      whenPresent: [],
      proofArtifacts: [{ checklist: 'CHECKLIST.md', stepNumber: 1, path: 'artifacts/baseline' }],
      ...(deterministic
        ? {
            deterministicChecks: [
              {
                checklist: 'CHECKLIST.md',
                stepNumber: 1,
                reference: 'checks.unit',
                command: 'true',
              },
            ],
          }
        : {}),
    }),
  );
  writeFileSync(path.join(dir, 'artifacts', 'report.md'), '# Report\n\nDone.\n');
  writeFileSync(path.join(dir, 'artifacts', 'learnings.md'), '- Nothing relevant.\n');
  const proof = path.join(dir, 'artifacts', 'baseline', 'run.json');
  writeFileSync(proof, '{"run":1}\n');
  const signalPath = path.join(dir, 'SIGNAL.json');
  const signal = (): Signal => JSON.parse(readFileSync(signalPath, 'utf8')) as Signal;
  const logs = t.mock.method(console, 'log', () => {});
  const errors = t.mock.method(console, 'error', () => {});

  for (const step of ['start', '1', '2', 'complete'])
    assert.equal(await handleChecklist(['mark', dir, step]), 0);
  const recorded = signal();
  assert.equal(recorded.status, 'complete');
  const claimed = Date.parse(recorded.checklistTiming.events[0]!.checkedAt);
  return { dir, proof, signalPath, signal, recorded, claimed, logs, errors };
}

// The send-back repair rewrites the proof after step 1 was claimed.
function rewriteProofAfterClaim(task: CompletedTask) {
  writeFileSync(task.proof, '{"run":2}\n');
  // A few ms past the claim: utimes stores seconds as a double, so +1 ms can floor back onto it.
  const after = new Date(task.claimed + 5);
  utimesSync(task.proof, after, after);
}

// Only step 1's `remarkedAt` is new: verdict, timestamp and attempt are as completion wrote them.
function assertVerdictKept(task: CompletedTask) {
  const kept = task.signal();
  const [step, ...rest] = kept.checklistTiming.events;
  assert.ok(step?.remarkedAt, 'the re-mark is on the record');
  const { remarkedAt: _remarkedAt, ...claim } = step;
  assert.deepEqual(
    { ...kept, checklistTiming: { ...kept.checklistTiming, events: [claim, ...rest] } },
    task.recorded,
  );
}

function spawnMark(dir: string, step: string) {
  const script = createRequire(import.meta.url).resolve(
    '@farmslot/agent-runtime/scripts/mark-checklist-step.cjs',
  );
  const result = spawnSync(process.execPath, [script, dir, step], { encoding: 'utf8' });
  return { status: result.status, stderr: result.stderr };
}
