const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { reviewRowMarkRefusal } = require('../scripts/review-row-marks.cjs');
const {
  CHECKLIST_TARGET_MANIFEST,
  terminalContractInputForChecklist,
} = require('../scripts/checklist-target.cjs');

const helper = path.resolve(__dirname, '../scripts/mark-checklist-step.cjs');
const ROWS = 6;
const agentCli = path.resolve(__dirname, '../bin/farmslot-agent.mjs');

function shiftReceipts(signalPath, ms) {
  const ledger = JSON.parse(readFileSync(signalPath, 'utf8'));
  for (const event of ledger.checklistTiming.events)
    event.checkedAt = new Date(Date.parse(event.checkedAt) + ms).toISOString();
  writeFileSync(signalPath, `${JSON.stringify(ledger, null, 2)}\n`);
}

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
  const shim = path.join(dir, 'mark');
  writeFileSync(
    shim,
    `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(helper)} ${JSON.stringify(dir)} "$@"\n`,
  );
  chmodSync(shim, 0o755);
  const signalPath = path.join(dir, 'REVIEW-SIGNAL.json');
  const signal = () => JSON.parse(readFileSync(signalPath, 'utf8'));
  const shift = (ms) => shiftReceipts(signalPath, ms);
  // Time spent reviewing between tool calls, without waiting: every receipt moves back 10s
  // (70s to undo `fresh`).
  const later = (ms = 10_000) => shift(-ms);
  // The opposite, independent of how long the next mark takes to start on a loaded host: the
  // receipts move ahead of the clock, so the next mark always lands within the pace window.
  const fresh = () => shift(60_000);
  return { dir, signal, later, fresh };
}

// One bash process per agent tool call, as the runners issue commands.
function command(dir, script) {
  return spawnSync('bash', ['-c', script], { cwd: dir, encoding: 'utf8' });
}

const markedRows = (signal) => signal.checklistTiming.events.map((event) => event.stepNumber);
const ticked = (dir, file = 'REVIEW.md') =>
  (readFileSync(path.join(dir, file), 'utf8').match(/^- \[x\]/gm) ?? []).length;

// A production warm round ran `for i in {4..34}; do mark $i; done`: 31 rows in one command, and
// finish accepted the review. Replayed here, only the loop's first row is recorded.
test('a loop that marks review rows is refused after its first row, through any entry', (t) => {
  const { dir, signal, later } = reviewTask(t);
  const loop = command(dir, `for i in {1..${ROWS}}; do ./mark $i; done`);
  assert.match(loop.stderr, /step 2 comes from the same command that marked step 1/);
  assert.deepEqual(markedRows(signal()), [1]);
  assert.equal(ticked(dir), 1);
  // The public CLI runs the engine from its own process and passes the command on.
  later();
  const cli = `for i in 2 3; do ${JSON.stringify(process.execPath)} ${JSON.stringify(agentCli)} mark . $i; done`;
  assert.match(command(dir, cli).stderr, /step 3 comes from the same command that marked step 2/);
  assert.deepEqual(markedRows(signal()), [1, 2]);
  // The review cannot finish on rows it never marked.
  assert.notEqual(command(dir, './mark complete').status, 0);
  assert.equal(signal().status, 'running');
});

// The batch-mark repro, on a team review skill's round: CHECKLIST.md under a review-pr contract,
// and the round's `mark` shim as such a round writes it (exec of FARMSLOT_MARK_CMD or the host
// CLI). One shell command loops over three rows from outside the round directory.
test('the batch-mark repro ticks one row on a review-pr round', (t) => {
  const { dir } = reviewTask(t);
  writeFileSync(path.join(dir, CHECKLIST_TARGET_MANIFEST), '{"checklist":"CHECKLIST.md"}\n');
  const rows = ['Record what is under review', 'List the changed files', 'Trace each change'];
  writeFileSync(
    path.join(dir, 'CHECKLIST.md'),
    rows.map((row, i) => `- [ ] ${i + 1}. ${row}\n`).join(''),
  );
  writeFileSync(
    path.join(dir, 'inputs', 'worker-terminal-contract.json'),
    JSON.stringify({ schemaVersion: 1, flowType: 'review-pr', requireSignal: true }),
  );
  writeFileSync(
    path.join(dir, 'mark'),
    '#!/usr/bin/env bash\nset -euo pipefail\nDIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"\n' +
      'exec ${FARMSLOT_MARK_CMD:-host-cli checklist mark} "$DIR" "$@"\n',
  );
  const loop = spawnSync('bash', ['-c', `for n in 1 2 3; do '${dir}/mark' $n 2>&1; done`], {
    cwd: tmpdir(),
    encoding: 'utf8',
    env: { ...process.env, FARMSLOT_MARK_CMD: `${process.execPath} ${helper}` },
  });
  assert.equal(ticked(dir, 'CHECKLIST.md'), 1, loop.stdout);
  assert.match(loop.stdout, /Refused: step 2 comes from the same command that marked step 1/);
});

// Another production round: a helper script wrote the ledger and called mark for each row. It
// is not a shell, so the pace rule stops it.
test('a helper script that marks a burst of rows is refused after its first row', (t) => {
  const { dir, signal } = reviewTask(t);
  writeFileSync(
    path.join(dir, 'apply.js'),
    "const { spawnSync } = require('node:child_process');\n" +
      "const { readFileSync, writeFileSync } = require('node:fs');\n" +
      `const burst = ${shiftReceipts.toString()};\n` +
      'for (const row of [1, 2, 3]) {\n' +
      "  spawnSync('./mark', [String(row)], { stdio: 'inherit' });\n" +
      // Its marks land milliseconds apart; keep that true on a loaded host.
      "  burst('REVIEW-SIGNAL.json', 60000);\n" +
      '}\n',
  );
  const run = command(dir, `${JSON.stringify(process.execPath)} apply.js`);
  assert.match(run.stderr, /step 2 follows step 1 with no review between them/);
  assert.deepEqual(markedRows(signal()), [1]);
});

// Parallel tool calls are separate commands that each pass the same-command rule. Review marks
// on one task are serialized, so the second one sees the first one's receipt.
test('parallel marks record one row and keep every receipt', async (t) => {
  const { dir, signal, later } = reviewTask(t);
  assert.equal(command(dir, './mark 1').status, 0);
  later();
  const marks = [2, 3, 4, 5].map(
    (row) =>
      new Promise((resolve) => {
        const child = spawn(path.join(dir, 'mark'), [String(row)], { cwd: dir, stdio: 'ignore' });
        child.on('exit', resolve);
      }),
  );
  await Promise.all(marks);
  assert.deepEqual(markedRows(signal()), [1, 2]);
  assert.equal(ticked(dir), 2);
});

// Admission, tick and receipt of one review mark happen under a task lock, so a parallel mark
// cannot pass the checks on a ledger the first one is about to change, or drop its receipt.
test('a review mark waits for the task lock, and a dead holder does not block it', async (t) => {
  const { dir, signal, later } = reviewTask(t);
  const lock = path.join(dir, '.review-mark.lock');
  writeFileSync(lock, String(process.pid));
  // From a shell that outlives the mark, so the holder (this test) is not the mark's parent.
  const child = spawn('bash', ['-c', './mark 1; exit $?'], { cwd: dir, stdio: 'ignore' });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(child.exitCode, null, 'the mark waits while the lock is held');
  assert.equal(ticked(dir), 0);
  rmSync(lock);
  assert.equal(await exited, 0);
  assert.deepEqual(markedRows(signal()), [1]);
  assert.equal(existsSync(lock), false, 'the mark releases its lock');
  // A holder that died without releasing it.
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
    encoding: 'utf8',
  }).stdout;
  writeFileSync(lock, dead);
  later();
  const marked = command(dir, './mark 2');
  assert.equal(marked.status, 0, marked.stderr);
  assert.deepEqual(markedRows(signal()), [1, 2]);
});

test('review rows marked one at a time complete, and --mark-last after the last row is fine', (t) => {
  const { dir, signal, later } = reviewTask(t);
  for (let row = 1; row < ROWS; row += 1) {
    const marked = command(dir, `./mark ${row}`);
    assert.equal(marked.status, 0, marked.stderr);
    later();
  }
  // Re-marking a recorded row is still the no-op it always was.
  assert.equal(command(dir, './mark 2').status, 0);
  later();
  // `--mark-last` on a fully checked list ticks nothing, so it is no second row.
  const completed = command(dir, `./mark ${ROWS} && ./mark complete --mark-last`);
  assert.equal(completed.status, 0, completed.stderr);
  assert.equal(signal().status, 'complete');
  const callers = signal().checklistTiming.events.map((event) => event.caller);
  assert.equal(new Set(callers).size, ROWS, 'each row records its own command');
});

test('separate commands 2.25s apart pass; rows 150ms apart do not', () => {
  const at = (ms) => Date.UTC(2026, 11, 12, 0, 0, 0, ms);
  const events = [{ stepNumber: 1, caller: 100, checkedAt: new Date(at(0)).toISOString() }];
  const mark = (now) =>
    reviewRowMarkRefusal({
      events,
      row: 2,
      carried: false,
      caller: { caller: 200, matches: [200] },
      complete: false,
      listed: new Map(),
      now: at(now),
    });
  assert.equal(mark(2250), null);
  assert.match(mark(150), /step 2 follows step 1/);
});

// Parallel calls that raced past the mark (an older engine had no lock), or a ledger written by
// an engine without these rules: the receipts still show the batch, and finish rejects it.
test('finish rejects a ledger whose rows were marked together', (t) => {
  const { dir, signal, later } = reviewTask(t);
  for (let row = 1; row <= ROWS; row += 1) {
    assert.equal(command(dir, `./mark ${row}`).status, 0);
    later();
  }
  const ledger = signal();
  const [, second, third, fourth, fifth] = ledger.checklistTiming.events;
  third.checkedAt = new Date(Date.parse(second.checkedAt) + 150).toISOString();
  fifth.caller = fourth.caller;
  writeFileSync(path.join(dir, 'REVIEW-SIGNAL.json'), `${JSON.stringify(ledger, null, 2)}\n`);
  const finish = command(dir, './mark complete');
  assert.equal(finish.status, 1, finish.stdout);
  assert.match(finish.stderr, /review steps 3, 5 were each marked by the command that marked/);
  assert.equal(signal().status, 'running');
});

// The standard final row tells the reviewer to run `mark complete --mark-last`; `mark N` on it
// runs that in a fresh process, for the same command.
test('marking the completion row in the same command as another row is refused', (t) => {
  const { dir, signal, later } = reviewTask(t);
  const rows = Array.from({ length: ROWS - 1 }, (_, i) => `- [ ] ${i + 1}. Review scope ${i + 1}`);
  writeFileSync(
    path.join(dir, 'REVIEW.md'),
    `${rows.join('\n')}\n- [ ] ${ROWS}. Finish: run \`./mark complete --mark-last\`\n`,
  );
  for (let row = 1; row < ROWS - 1; row += 1) {
    assert.equal(command(dir, `./mark ${row}`).status, 0);
    later();
  }
  const pair = command(dir, `./mark ${ROWS - 1} && ./mark ${ROWS}`);
  assert.match(pair.stderr, /the last row comes from the same command that marked step 5/);
  assert.equal(signal().status, 'running');
  assert.equal(ticked(dir), ROWS - 1);
});

// A domain review runs as a child unit; its completion ticks the parent review row.
test('a child unit completion awards its parent review row under the same rules', (t) => {
  const { dir, signal, later, fresh } = reviewTask(t);
  assert.equal(command(dir, './mark 1').status, 0);
  const start = command(dir, './mark sub start dr --step 2 --from "inline:- [ ] 1. Domain"');
  assert.equal(start.status, 0, start.stderr);
  assert.equal(command(dir, './mark sub dr 1').status, 0);
  fresh();
  assert.match(command(dir, './mark sub dr complete').stderr, /step 2 follows step 1/);
  later(70_000);
  const chained = command(dir, './mark sub dr complete && ./mark 3');
  assert.match(chained.stderr, /step 3 comes from the same command that marked step 2/);
  assert.deepEqual(markedRows(signal()), [1, 2]);
});

// A warm round's start lists the rows whose scope did not change since the last round, and each
// is ticked right after the reviewed row before it, with no model turn.
test('carried rows are exempt when the round start listed them', (t) => {
  const { dir, signal, later, fresh } = reviewTask(t);
  assert.match(
    command(dir, './mark 1 --carried').stderr,
    /step 1 is not listed in inputs\/carried.json/,
  );
  const listing = (rows) =>
    writeFileSync(
      path.join(dir, 'inputs', 'carried.json'),
      JSON.stringify({ carried: rows.map((row) => ({ row, outcome: 'PASS', from_round: 'r1' })) }),
    );
  listing([2, 3, 5]);
  const opened = command(dir, './mark 1 && ./mark 2 --carried && ./mark 3 --carried');
  assert.equal(opened.status, 0, opened.stderr);
  // Row 4 still needs its own review after row 1.
  fresh();
  assert.match(command(dir, './mark 4').stderr, /step 4 follows step 1/);
  later(70_000);
  assert.equal(command(dir, './mark 4 && ./mark 5 --carried').status, 0);
  later();
  assert.equal(command(dir, './mark 6').status, 0);
  // A carried row the listing no longer holds fails the ledger.
  listing([2, 3]);
  assert.match(command(dir, './mark complete').stderr, /steps 5 are marked carried/);
  listing([2, 3, 5]);
  const completed = command(dir, './mark complete');
  assert.equal(completed.status, 0, completed.stderr);
  const carried = signal().checklistTiming.events.filter((event) => event.carried);
  assert.deepEqual(
    carried.map((event) => [event.stepNumber, event.carried]),
    [2, 3, 5].map((row) => [row, { fromRound: 'r1' }]),
  );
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
