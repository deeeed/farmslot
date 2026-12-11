const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  CHECKLIST_TARGET_MANIFEST,
  terminalContractInputForChecklist,
} = require('../scripts/checklist-target.cjs');

const helper = path.resolve(__dirname, '../scripts/mark-checklist-step.cjs');
const ROWS = 6;

/** A reviewer task as a review dispatch writes it: REVIEW.md, its contract and a `mark` shim. */
function reviewTask(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'farmslot-review-rows-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'inputs'), { recursive: true });
  mkdirSync(path.join(dir, 'artifacts'), { recursive: true });
  writeFileSync(path.join(dir, CHECKLIST_TARGET_MANIFEST), '{"checklist":"REVIEW.md"}\n');
  const rows = Array.from({ length: ROWS }, (_, i) => `- [ ] ${i + 1}. Review scope ${i + 1}`);
  writeFileSync(path.join(dir, 'REVIEW.md'), `${rows.join('\n')}\n`);
  writeFileSync(
    path.join(dir, terminalContractInputForChecklist('REVIEW.md')),
    JSON.stringify({
      schemaVersion: 1,
      flowType: 'review',
      requireSignal: true,
      commands: {
        complete: { report: 'artifacts/review-feedback.md', artifacts: [] },
        'no-change': { artifacts: [] },
        blocked: { artifacts: [] },
      },
      whenPresent: [],
    }),
  );
  writeFileSync(path.join(dir, 'artifacts/review-feedback.md'), '# Review\n\nAPPROVE\n');
  // The task shim execs the mark engine, so the engine's parent is the shell that ran `mark`.
  const shim = path.join(dir, 'mark');
  writeFileSync(
    shim,
    `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(helper)} ${JSON.stringify(dir)} "$@"\n`,
  );
  chmodSync(shim, 0o755);
  const signal = () => JSON.parse(readFileSync(path.join(dir, 'REVIEW-SIGNAL.json'), 'utf8'));
  return { dir, signal };
}

// One bash process per agent tool call, as the runners issue commands.
function command(dir, script) {
  const env = { ...process.env };
  delete env.FARMSLOT_MARK_CALLER_PID;
  return spawnSync('bash', ['-c', script], { cwd: dir, encoding: 'utf8', env });
}

const markedRows = (signal) => signal.checklistTiming.events.map((event) => event.stepNumber);

// mobile#41795 warm r2: `for i in {4..34}; do mark $i; done` marked 31 rows in one command and
// finish accepted the review. Replayed here, only the loop's first row is recorded.
test('a loop that marks review rows in one command is refused after its first row', (t) => {
  const { dir, signal } = reviewTask(t);
  const loop = command(dir, `for i in {1..${ROWS}}; do ./mark $i; done`);
  assert.match(loop.stderr, /step 2 comes from the same command that marked step 1/);
  assert.deepEqual(markedRows(signal()), [1]);
  assert.match(readFileSync(path.join(dir, 'REVIEW.md'), 'utf8'), /- \[ \] 2\./);
  // `&&` chains are one command too.
  assert.notEqual(command(dir, './mark 2 && ./mark 3').status, 0);
  assert.deepEqual(markedRows(signal()), [1, 2]);
  // The review cannot finish on rows it never marked.
  assert.notEqual(command(dir, './mark complete').status, 0);
  assert.equal(signal().status, 'running');
});

test('one review row per command completes', (t) => {
  const { dir, signal } = reviewTask(t);
  for (let row = 1; row <= ROWS; row += 1) {
    const marked = command(dir, `./mark ${row}`);
    assert.equal(marked.status, 0, marked.stderr);
  }
  // Re-marking a recorded row is still the no-op it always was.
  assert.equal(command(dir, './mark 2').status, 0);
  const completed = command(dir, './mark complete');
  assert.equal(completed.status, 0, completed.stderr);
  assert.equal(signal().status, 'complete');
  const callers = signal().checklistTiming.events.map((event) => event.caller);
  assert.equal(new Set(callers).size, ROWS, 'each row records its own command');
});

// A ledger written around the refusal (a mark engine without it, or an edited signal) still
// shows the batch in its receipts, and finish rejects it.
test('finish rejects a ledger whose rows were marked by one command', (t) => {
  const { dir, signal } = reviewTask(t);
  for (let row = 1; row <= ROWS; row += 1) assert.equal(command(dir, `./mark ${row}`).status, 0);
  const ledger = signal();
  const batchCaller = ledger.checklistTiming.events[1].caller;
  for (const event of ledger.checklistTiming.events.slice(1, 4)) event.caller = batchCaller;
  writeFileSync(path.join(dir, 'REVIEW-SIGNAL.json'), `${JSON.stringify(ledger, null, 2)}\n`);
  const finish = command(dir, './mark complete');
  assert.equal(finish.status, 1, finish.stdout);
  assert.match(finish.stderr, /marked together by one command \(steps 2, 3, 4\)/);
  assert.equal(signal().status, 'running');
});

test('a worker checklist keeps marking several rows in one command', (t) => {
  const { dir, signal } = reviewTask(t);
  writeFileSync(path.join(dir, CHECKLIST_TARGET_MANIFEST), '{"checklist":"CHECKLIST.md"}\n');
  writeFileSync(path.join(dir, 'CHECKLIST.md'), '- [ ] 1. Build\n- [ ] 2. Test\n');
  assert.equal(command(dir, './mark 1 && ./mark 2').status, 0);
  const worker = JSON.parse(readFileSync(path.join(dir, 'SIGNAL.json'), 'utf8'));
  assert.deepEqual(markedRows(worker), [1, 2]);
  assert.equal(worker.checklistTiming.events[0].caller, undefined);
  assert.throws(signal, /ENOENT/);
});

// Codex's seatbelt hides process names, so the parent is unverified: the agent parents every
// exec'd single command. Its separate calls landed 2-3s apart; a loop's marks about 55ms apart.
test('an unverified caller counts as one command only at a loop pace', () => {
  const { reviewRowMarkRefusal } = require('../scripts/review-row-marks.cjs');
  const at = (ms) => new Date(Date.UTC(2026, 11, 12, 0, 0, 0, ms)).toISOString();
  const agent = { fields: { caller: 4242, callerUnverified: true }, matches: [4242, 9000] };
  const marked = [{ stepNumber: 1, caller: 4242, callerUnverified: true, checkedAt: at(0) }];
  const mark = (row, ms, events = marked) =>
    reviewRowMarkRefusal({ caller: agent, events, row, terminalCommand: null, now: at(ms) });
  assert.match(mark(2, 55), /same command that marked step 1/);
  assert.equal(mark(2, 2250), null);
  const separate = [...marked, { ...marked[0], stepNumber: 2, checkedAt: at(2250) }];
  const finish = (events) =>
    reviewRowMarkRefusal({
      caller: agent,
      events,
      row: null,
      terminalCommand: 'complete',
      now: at(9000),
    });
  assert.equal(finish(separate), null);
  assert.match(
    finish([...marked, { ...marked[0], stepNumber: 2, checkedAt: at(55) }]),
    /steps 1, 2/,
  );
});
