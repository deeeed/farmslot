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
const agentCli = path.resolve(__dirname, '../bin/farmslot-agent.mjs');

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
  // Time passing between tool calls, without waiting: every receipt moves back 10s.
  const later = () => {
    const ledger = signal();
    for (const event of ledger.checklistTiming.events)
      event.checkedAt = new Date(Date.parse(event.checkedAt) - 10_000).toISOString();
    writeFileSync(signalPath, `${JSON.stringify(ledger, null, 2)}\n`);
  };
  return { dir, signal, later };
}

// One bash process per agent tool call, as the runners issue commands.
function command(dir, script) {
  return spawnSync('bash', ['-c', script], { cwd: dir, encoding: 'utf8' });
}

const markedRows = (signal) => signal.checklistTiming.events.map((event) => event.stepNumber);
const boxes = (dir) => readFileSync(path.join(dir, 'REVIEW.md'), 'utf8');

// A production warm round ran `for i in {4..34}; do mark $i; done`: 31 rows in one command, and
// finish accepted the review. Replayed here, only the loop's first row is recorded.
test('a loop that marks review rows is refused after its first row, through any entry', (t) => {
  const { dir, signal, later } = reviewTask(t);
  const loop = command(dir, `for i in {1..${ROWS}}; do ./mark $i; done`);
  assert.match(loop.stderr, /step 2 follows step 1 with no review between them/);
  assert.deepEqual(markedRows(signal()), [1]);
  assert.match(boxes(dir), /- \[ \] 2\./);
  // The public CLI spawns the engine from its own process; the pace holds all the same.
  later();
  const cli = `for i in 2 3; do ${JSON.stringify(process.execPath)} ${JSON.stringify(agentCli)} mark . $i; done`;
  assert.match(command(dir, cli).stderr, /step 3 follows step 2/);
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
  const ticked = readFileSync(path.join(dir, 'CHECKLIST.md'), 'utf8').match(/^- \[x\]/gm) ?? [];
  assert.equal(ticked.length, 1, loop.stdout);
  assert.match(loop.stdout, /Refused: step 2 follows step 1/);
});

// Another production round: a helper script wrote the ledger and called mark for a batch of rows.
test('a helper script that marks a batch is refused after its first row', (t) => {
  const { dir, signal } = reviewTask(t);
  writeFileSync(
    path.join(dir, 'apply.js'),
    "const { spawnSync } = require('node:child_process');\n" +
      "for (const row of [1, 2, 3]) spawnSync('./mark', [String(row)], { stdio: 'inherit' });\n",
  );
  command(dir, `${JSON.stringify(process.execPath)} apply.js`);
  assert.deepEqual(markedRows(signal()), [1]);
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
});

// Parallel tool calls can each read the ledger before the other writes, so both pass the mark;
// an older engine never checked. The receipts still show it, and finish rejects them.
test('finish rejects a ledger whose rows were marked together', (t) => {
  const { dir, signal, later } = reviewTask(t);
  for (let row = 1; row <= ROWS; row += 1) {
    assert.equal(command(dir, `./mark ${row}`).status, 0);
    later();
  }
  const ledger = signal();
  const [, second, third, fourth] = ledger.checklistTiming.events;
  third.checkedAt = new Date(Date.parse(second.checkedAt) + 150).toISOString();
  fourth.checkedAt = new Date(Date.parse(second.checkedAt) + 300).toISOString();
  writeFileSync(path.join(dir, 'REVIEW-SIGNAL.json'), `${JSON.stringify(ledger, null, 2)}\n`);
  const finish = command(dir, './mark complete');
  assert.equal(finish.status, 1, finish.stdout);
  assert.match(finish.stderr, /review steps 3, 4 were each marked right after the row before/);
  assert.equal(signal().status, 'running');
});

// The standard final row tells the reviewer to run `mark complete --mark-last`; `mark N` on it
// runs that in a fresh process, which must not reset the pace.
test('marking the completion row right after another row is refused', (t) => {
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
  assert.match(pair.stderr, /the last row follows step 5 with no review between them/);
  assert.equal(signal().status, 'running');
  assert.match(boxes(dir), new RegExp(`- \\[ \\] ${ROWS}\\.`));
});

// A domain review runs as a child unit; its completion ticks the parent review row.
test('a child unit completion awards its parent review row at the same pace', (t) => {
  const { dir, signal, later } = reviewTask(t);
  assert.equal(command(dir, './mark 1').status, 0);
  const start = command(dir, './mark sub start dr --step 2 --from "inline:- [ ] 1. Domain"');
  assert.equal(start.status, 0, start.stderr);
  assert.equal(command(dir, './mark sub dr 1').status, 0);
  assert.match(command(dir, './mark sub dr complete').stderr, /step 2 follows step 1/);
  later();
  const chained = command(dir, './mark sub dr complete && ./mark 3');
  assert.match(chained.stderr, /step 3 follows step 2/);
  assert.deepEqual(markedRows(signal()), [1, 2]);
});

// A warm round carries the rows whose scope did not change since the last round. Rows go in
// order, so each carried row is ticked right after the reviewed row before it.
test('carried rows neither wait for the pace nor reset it', (t) => {
  const { dir, signal, later } = reviewTask(t);
  const carry = (row) => `./mark ${row} --carried "unchanged since r1"`;
  const opened = command(dir, `./mark 1 && ${carry(2)} && ${carry(3)}`);
  assert.equal(opened.status, 0, opened.stderr);
  // Row 4 still needs its own review after row 1.
  assert.match(command(dir, './mark 4').stderr, /step 4 follows step 1/);
  later();
  assert.equal(command(dir, `./mark 4 && ${carry(5)}`).status, 0);
  later();
  assert.equal(command(dir, './mark 6').status, 0);
  const completed = command(dir, './mark complete');
  assert.equal(completed.status, 0, completed.stderr);
  const carried = signal().checklistTiming.events.filter((event) => event.carried);
  assert.deepEqual(
    carried.map((event) => [event.stepNumber, event.reason]),
    [2, 3, 5].map((row) => [row, 'unchanged since r1']),
  );
});

test('a worker checklist keeps marking several rows in one command', (t) => {
  const { dir, signal } = reviewTask(t);
  writeFileSync(path.join(dir, CHECKLIST_TARGET_MANIFEST), '{"checklist":"CHECKLIST.md"}\n');
  writeFileSync(path.join(dir, 'CHECKLIST.md'), '- [ ] 1. Build\n- [ ] 2. Test\n');
  assert.equal(command(dir, './mark 1 && ./mark 2').status, 0);
  const worker = JSON.parse(readFileSync(path.join(dir, 'SIGNAL.json'), 'utf8'));
  assert.deepEqual(markedRows(worker), [1, 2]);
  assert.throws(signal, /ENOENT/);
});
