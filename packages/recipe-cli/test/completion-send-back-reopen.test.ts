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
  test(`a completion send-back reopens the signal on a stale re-mark of ${kind} so completion succeeds`, async (t) => {
    await sendBackRoundTrip(t, deterministic);
  });
}

async function sendBackRoundTrip(t: TestContext, deterministic: boolean) {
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
  const signal = (): Signal =>
    JSON.parse(readFileSync(path.join(dir, 'SIGNAL.json'), 'utf8')) as Signal;
  const logs = t.mock.method(console, 'log', () => {});
  const errors = t.mock.method(console, 'error', () => {});

  assert.equal(await handleChecklist(['mark', dir, 'start']), 0);
  assert.equal(await handleChecklist(['mark', dir, '1']), 0);
  assert.equal(await handleChecklist(['mark', dir, '2']), 0);
  assert.equal(await handleChecklist(['mark', dir, 'complete']), 0);
  const recorded = signal();
  assert.equal(recorded.status, 'complete');

  // The send-back repair rewrites the proof after step 1 was claimed.
  const claimed = Date.parse(recorded.checklistTiming.events[0]!.checkedAt);
  writeFileSync(proof, '{"run":2}\n');
  // A few ms past the claim: utimes stores seconds as a double, so +1 ms can floor back onto it.
  utimesSync(proof, new Date(claimed + 5), new Date(claimed + 5));
  const refused = spawnMark(dir, 'complete');
  assert.notEqual(refused.status, 0, 'completion refuses the stale claim');
  assert.match(refused.stderr, /mark the step again now the evidence is current/);

  logs.mock.resetCalls();
  assert.equal(await handleChecklist(['mark', dir, '1']), 0);
  assert.doesNotMatch(String(logs.mock.calls.at(-1)?.arguments[0]), /ignoring non-terminal mark/);
  const reopened = signal();
  assert.equal(reopened.status, 'running', 'the re-mark reopens the signal');
  assert.equal(reopened.attemptId, recorded.attemptId, 'same attempt');
  assert.ok(reopened.checklistTiming.events[0]!.remarkedAt, 'the re-mark is on the record');
  assert.equal(reopened.disposition, undefined, 'no stale verdict survives the reopen');

  assert.equal(await handleChecklist(['mark', dir, 'complete']), 0);
  const completed = signal();
  assert.equal(completed.status, 'complete');
  assert.equal(completed.attemptId, recorded.attemptId);
  // The resumed monitor consumes only a signal newer than the send-back floor.
  assert.ok(Date.parse(completed.timestamp) > Date.parse(recorded.timestamp));
  assert.equal(errors.mock.callCount(), 0);
}

test('a complete signal still ignores a re-mark whose proof is current', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'host-send-back-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'CHECKLIST.md'), '## Steps\n- [x] 1. Run the baseline\n');
  const completed = JSON.stringify({ status: 'complete', attemptId: 'done', timestamp: 'x' });
  writeFileSync(path.join(dir, 'SIGNAL.json'), completed);
  const logs = t.mock.method(console, 'log', () => {});
  assert.equal(await handleChecklist(['mark', dir, '1']), 0);
  assert.match(String(logs.mock.calls.at(-1)?.arguments[0]), /ignoring non-terminal mark 1/);
  assert.equal(readFileSync(path.join(dir, 'SIGNAL.json'), 'utf8'), completed);
});

function spawnMark(dir: string, step: string) {
  const script = createRequire(import.meta.url).resolve(
    '@farmslot/agent-runtime/scripts/mark-checklist-step.cjs',
  );
  const result = spawnSync(process.execPath, [script, dir, step], { encoding: 'utf8' });
  return { status: result.status, stderr: result.stderr };
}
