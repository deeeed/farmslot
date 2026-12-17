import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { buildMarkShim, defaultMarkCommand } from '@farmslot/agent-runtime';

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
// These cases drive `farmslot task mark` (handleChecklist); the `./mark` cases below
// drive the task's generated shim, which runs the mark script directly. Each runs a
// plain proof step and one that also declares a deterministic check.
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

// The direct entry point: the `./mark` shim task init writes, running the mark script.
for (const deterministic of [false, true]) {
  const kind = deterministic ? 'a deterministic proof step' : 'a proof step';
  test(`./mark on a stale re-mark of ${kind} keeps the verdict and ./mark complete publishes`, async (t) => {
    const task = await completedTask(t, deterministic);
    rewriteProofAfterClaim(task);
    const remark = runShim(task.dir, '1');
    assert.equal(remark.status, 0, remark.stderr);
    assert.match(remark.stdout, /re-marked step 1 over its rewritten proof/);
    assertVerdictKept(task);

    const completed = runShim(task.dir, 'complete');
    assert.equal(completed.status, 0, completed.stderr);
    const signal = task.signal();
    assert.equal(signal.status, 'complete');
    assert.equal(signal.attemptId, task.recorded.attemptId);
    assert.ok(Date.parse(signal.timestamp) > Date.parse(task.recorded.timestamp));
  });
}

test('./mark on a re-mark whose declared proof is current leaves the signal byte-identical', async (t) => {
  const task = await completedTask(t, false);
  const before = new Date(task.claimed - 1000);
  utimesSync(task.proof, before, before);
  const bytes = readFileSync(task.signalPath, 'utf8');
  const remark = runShim(task.dir, '1');
  assert.equal(remark.status, 0, remark.stderr);
  assert.match(remark.stdout, /ignoring non-terminal mark 1/);
  assert.equal(readFileSync(task.signalPath, 'utf8'), bytes);
});

type CompletedTask = Awaited<ReturnType<typeof completedTask>>;

// A completed task whose step 1 declares its proof at artifacts/baseline.
async function completedTask(
  t: TestContext,
  deterministic: boolean,
  marks: string[][] = [['start'], ['1'], ['2'], ['complete']],
) {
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
  writeFileSync(path.join(dir, 'mark'), buildMarkShim(defaultMarkCommand(), true));
  chmodSync(path.join(dir, 'mark'), 0o755);
  const proof = path.join(dir, 'artifacts', 'baseline', 'run.json');
  writeFileSync(proof, '{"run":1}\n');
  const signalPath = path.join(dir, 'SIGNAL.json');
  const signal = (): Signal => JSON.parse(readFileSync(signalPath, 'utf8')) as Signal;
  const logs = t.mock.method(console, 'log', () => {});
  const errors = t.mock.method(console, 'error', () => {});

  for (const step of marks) assert.equal(await handleChecklist(['mark', dir, ...step]), 0);
  const recorded = signal();
  const last = marks.at(-1)?.[0];
  if (last === 'complete' || last === 'blocked') assert.equal(recorded.status, last);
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

// A blocked run: step 1 claimed, then `mark blocked`. Numbered marks on it are never a silent no-op.
const blockedTask = (t: TestContext) =>
  completedTask(t, false, [['start'], ['1'], ['blocked', '--reason', 'waiting']]);

test('a stale re-mark on a blocked run restates the claim and names start', async (t) => {
  const task = await blockedTask(t);
  rewriteProofAfterClaim(task);
  assert.equal(await handleChecklist(['mark', task.dir, '1']), 0);
  assertVerdictKept(task);
  assert.match(
    String(task.logs.mock.calls.at(-1)?.arguments[0]),
    /farmslot task mark .* start --checklist CHECKLIST\.md --signal SIGNAL\.json resumes the run/,
  );
  const direct = await blockedTask(t);
  rewriteProofAfterClaim(direct);
  const remark = runShim(direct.dir, '1');
  assert.equal(remark.status, 0, remark.stderr);
  assert.match(remark.stdout, /status=blocked; re-marked step 1 over its rewritten proof/);
  assertVerdictKept(direct);
});

test('a numbered mark on a blocked run refuses with start, then start reopens it', async (t) => {
  const task = await blockedTask(t);
  const before = new Date(task.claimed - 1000);
  utimesSync(task.proof, before, before);
  const bytes = readFileSync(task.signalPath, 'utf8');
  assert.equal(await handleChecklist(['mark', task.dir, '2']), 1);
  assert.match(
    String(task.errors.mock.calls.at(-1)?.arguments[0]),
    /status=blocked; step 2 was not marked\. Resume the run with farmslot task mark .* start/,
  );
  const direct = runShim(task.dir, '2');
  assert.equal(direct.status, 1);
  assert.match(direct.stderr, /step 2 was not marked\. Resume the run with .*mark start/);
  assert.equal(readFileSync(task.signalPath, 'utf8'), bytes);

  assert.equal(await handleChecklist(['mark', task.dir, 'start']), 0);
  assert.equal(await handleChecklist(['mark', task.dir, '2']), 0);
  const resumed = task.signal();
  assert.equal(resumed.status, 'running');
  assert.deepEqual(
    resumed.checklistTiming.events.map((event) => event.stepNumber),
    [1, 2],
  );
});

test('a numbered mark on a step a blocked child owns names that child', async (t) => {
  const task = await completedTask(t, false, [['start'], ['1']]);
  const child = ['sub', 'start', 'review', '--step', '2', '--from', 'inline:- [ ] one\n'];
  assert.equal(await handleChecklist(['mark', task.dir, ...child]), 0);
  const blocked = ['sub', 'review', 'blocked', '--reason', 'needs the diff'];
  assert.equal(await handleChecklist(['mark', task.dir, ...blocked]), 0);
  assert.equal(task.signal().status, 'blocked');
  const bytes = readFileSync(task.signalPath, 'utf8');
  assert.equal(await handleChecklist(['mark', task.dir, '2']), 1);
  assert.match(
    String(task.errors.mock.calls.at(-1)?.arguments[0]),
    /step 2 is owned by subtask review, blocked \(needs the diff\); resume it with \.\/mark sub review <rows>, then \.\/mark sub review complete/,
  );
  assert.equal(readFileSync(task.signalPath, 'utf8'), bytes);
});

test('the printed resume stays bound to its checklist when a role switch repoints the task', async (t) => {
  const task = await completedTask(t, false, [['start'], ['1'], ['blocked', '--reason', 'parent']]);
  const write = (name: string, value: string) => writeFileSync(path.join(task.dir, name), value);
  const manifest = (checklist: string, signal: string) =>
    write('checklist-target.json', JSON.stringify({ checklist, signal }));
  write('REVIEW-FIX.md', '## Steps\n- [ ] 1. Fix\n- [ ] 2. Push\n');
  manifest('REVIEW-FIX.md', 'REVIEW-FIX-SIGNAL.json');
  for (const step of [['start'], ['1'], ['blocked', '--reason', 'review fix']])
    assert.equal(await handleChecklist(['mark', task.dir, ...step]), 0);
  // Another role's checklist, blocked too, that a wrongly bound resume would reopen.
  write('REVIEW.md', '## Steps\n- [ ] 1. Review\n');
  write('REVIEW-SIGNAL.json', `${JSON.stringify({ status: 'blocked', reason: 'review' })}\n`);
  const untouched = ['SIGNAL.json', 'REVIEW-SIGNAL.json'].map((name) => [
    name,
    readFileSync(path.join(task.dir, name), 'utf8'),
  ]);
  const bound = 'start --checklist REVIEW-FIX\\.md --signal REVIEW-FIX-SIGNAL\\.json';
  assert.equal(await handleChecklist(['mark', task.dir, '2']), 1);
  assert.match(
    String(task.errors.mock.calls.at(-1)?.arguments[0]),
    new RegExp(`Resume the run with farmslot task mark \\S+ ${bound},`),
  );
  // The direct entry point prints its own command; the role switch lands before it runs.
  const refused = spawnSync(path.join(task.dir, 'mark'), ['2'], { encoding: 'utf8' });
  assert.equal(refused.status, 1);
  const resume = /Resume the run with (.+), then mark it\./.exec(refused.stderr)?.[1];
  assert.match(resume ?? '', new RegExp(`mark ${bound}$`));
  manifest('REVIEW.md', 'REVIEW-SIGNAL.json');
  const resumed = spawnSync('sh', ['-c', resume ?? 'false'], { encoding: 'utf8' });
  assert.equal(resumed.status, 0, resumed.stderr);
  const reviewFix = readFileSync(path.join(task.dir, 'REVIEW-FIX-SIGNAL.json'), 'utf8');
  assert.equal((JSON.parse(reviewFix) as Signal).status, 'running');
  for (const [name, bytes] of untouched)
    assert.equal(readFileSync(path.join(task.dir, name), 'utf8'), bytes, name);
});

function spawnMark(dir: string, step: string) {
  const script = createRequire(import.meta.url).resolve(
    '@farmslot/agent-runtime/scripts/mark-checklist-step.cjs',
  );
  const result = spawnSync(process.execPath, [script, dir, step], { encoding: 'utf8' });
  return { status: result.status, stderr: result.stderr };
}

function runShim(dir: string, step: string) {
  const result = spawnSync(path.join(dir, 'mark'), [step], { encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}
