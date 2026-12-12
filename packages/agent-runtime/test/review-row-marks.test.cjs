const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { usablePython } = require('@farmslot/protocol/scripts/python.mjs');
const {
  batchMarkedRows,
  reviewRowMarkRefusal,
  processArgs,
  shellRunsOneCommand,
} = require('../scripts/review-row-marks.cjs');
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
function command(dir, script, env = process.env) {
  return spawnSync('bash', ['-c', script], { cwd: dir, encoding: 'utf8', env });
}

const markedRows = (signal) => signal.checklistTiming.events.map((event) => event.stepNumber);
const checkedRows = (dir, file = 'REVIEW.md') =>
  [...readFileSync(path.join(dir, file), 'utf8').matchAll(/^- \[x\] (\d+)\./gm)].map((m) =>
    Number(m[1]),
  );
const ticked = (dir, file) => checkedRows(dir, file).length;

/** Every file under `dir` but the lock, with its content: what a refused command must not change. */
function snapshot(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.parentPath.includes('.review-mark.lock'))
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort()
    .map((file) => [path.relative(dir, file), readFileSync(file, 'utf8')]);
}

/** A live process holding the task's review-mark lock, and the env that waits 50ms for it. */
function holdLock(t, dir) {
  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
    stdio: 'ignore',
  });
  const gone = new Promise((resolve) => holder.on('exit', resolve));
  t.after(() => holder.kill());
  const lock = path.join(dir, '.review-mark.lock');
  mkdirSync(lock);
  writeFileSync(path.join(lock, `${holder.pid}-held`), '');
  const env = { ...process.env, FARMSLOT_REVIEW_MARK_LOCK_WAIT_MS: '50' };
  const refusal = new RegExp(`another review mark \\(process ${holder.pid}\\) is still running`);
  return { holder, gone, lock, env, refusal };
}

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
// on one task are serialized, so each sees the receipts of the ones before it: whichever rows
// land, every ticked box has its receipt and none of them reads as batched.
test('parallel marks keep a receipt for every box and no batched row', async (t) => {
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
  const { events } = signal().checklistTiming;
  assert.ok(events.length >= 2, 'the first parallel mark lands');
  const receipts = events.map((event) => event.stepNumber).sort((a, b) => a - b);
  assert.deepEqual(checkedRows(dir), receipts);
  assert.deepEqual(batchMarkedRows(events), []);
});

// Admission, tick and receipt of one review mark happen under a task lock, so a parallel mark
// cannot pass the checks on a ledger the first one is about to change, or drop its receipt.
test('a review mark waits for a live lock holder, and a dead one does not block it', async (t) => {
  const { dir, signal } = reviewTask(t);
  const { holder, gone, lock, env, refusal } = holdLock(t, dir);
  const waited = command(dir, './mark 1', env);
  assert.equal(waited.status, 1);
  assert.match(waited.stderr, refusal);
  assert.equal(ticked(dir), 0);
  // The holder exits without releasing the lock.
  holder.kill();
  await gone;
  const marked = command(dir, './mark 1', env);
  assert.equal(marked.status, 0, marked.stderr);
  assert.deepEqual(markedRows(signal()), [1]);
  assert.equal(existsSync(lock), false, 'the mark releases its lock');
});

// A child command that can write the parent's review signal takes the lock before its first
// write, so a refusal leaves the child, its checklist and the parent as they were.
test('a child command refused by the lock changes nothing', async (t) => {
  const { dir, signal } = reviewTask(t);
  assert.equal(command(dir, './mark 1').status, 0);
  const start = command(dir, './mark sub start dr --step 2 --from "inline:- [ ] 1. Domain"');
  assert.equal(start.status, 0, start.stderr);
  const before = snapshot(dir);
  const { env, refusal } = holdLock(t, dir);
  for (const step of ['sub dr blocked --reason stuck', 'sub dr 1', 'sub dr complete']) {
    const refused = command(dir, `./mark ${step}`, env);
    assert.match(refused.stderr, refusal, step);
    assert.deepEqual(snapshot(dir), before, step);
  }
  assert.equal(signal().status, 'running');
});

/** Marks rows 1 and 2 from one shell reading commands from its input, with a review between. */
function typedMarks(t, options) {
  const { dir, signal } = reviewTask(t);
  writeFileSync(
    path.join(dir, 'review.js'),
    `const shift = ${shiftReceipts.toString()};\n` +
      "const { readFileSync, writeFileSync } = require('node:fs');\n" +
      "shift('REVIEW-SIGNAL.json', -10000);\n",
  );
  const review = `${JSON.stringify(process.execPath)} review.js`;
  const typed = spawnSync('bash', options, {
    cwd: dir,
    encoding: 'utf8',
    input: `./mark 1\n${review}\n./mark 2\n`,
  });
  assert.deepEqual(markedRows(signal()), [1, 2], `bash ${options.join(' ')}: ${typed.stderr}`);
  return { dir, review };
}

// A shell that reads commands from its input (an interactive one, or a runner's persistent
// shell) outlives many commands, so it does not make its marks one command, whatever options it
// started with. `-c` with options still runs one command.
test('marks typed into one persistent shell are separate commands', (t) => {
  for (const options of [
    ['-o', 'pipefail'],
    ['--norc', '-i', '-o', 'pipefail'],
  ]) {
    typedMarks(t, options);
  }
  const { dir, review } = typedMarks(t, []);
  spawnSync('bash', ['-c', review], { cwd: dir });
  const chain = spawnSync('bash', ['-o', 'pipefail', '-c', './mark 3; ./mark 4'], {
    cwd: dir,
    encoding: 'utf8',
  });
  assert.match(chain.stderr, /step 4 comes from the same command that marked step 3/);
});

// A shell's init file under a path with spaces must not read as a script the shell runs, even
// when a shorter path made of its first words also exists (`~/.bashrc` and `~/.bashrc local`).
test('a persistent shell with an init file under a path with a space is many commands', (t) => {
  const rcDir = mkdtempSync(path.join(tmpdir(), 'farmslot shell rc - backup '));
  t.after(() => rmSync(rcDir, { recursive: true, force: true }));
  const rc = path.join(rcDir, '.bashrc');
  writeFileSync(rc, '');
  writeFileSync(`${rc} local`, '');
  typedMarks(t, ['--init-file', rc]);
  typedMarks(t, ['--rcfile', rc, '-i']);
  typedMarks(t, ['--rcfile', `${rc} local`, '-i']);
});

test('process arguments are read exactly, spaces and all', (t) => {
  const args = ['-c', 'read _', 'sh', '--rcfile', '/tmp/.bashrc local', '-i'];
  const child = spawn('/bin/sh', args, { stdio: ['pipe', 'ignore', 'ignore'] });
  t.after(() => child.kill());
  assert.deepEqual(processArgs(child.pid), ['/bin/sh', ...args]);
  // An exited process has nothing exact to read, so only the pace rule applies to it.
  assert.equal(processArgs(spawnSync('/usr/bin/true').pid), null);
});

const FIXED_PYTHONS = [
  '/Library/Developer/CommandLineTools/usr/bin/python3',
  '/Applications/Xcode.app/Contents/Developer/usr/bin/python3',
  '/opt/homebrew/bin/python3',
  '/usr/local/bin/python3',
];

/**
 * A pyenv-only Mac: the fixed interpreters are hidden by a sandbox and python3 is a PATH shim
 * running `shimBody`. Runs `script` in a review task, by default marking rows 1 and 2 from one
 * command, 10 s of review apart. The sandbox also blocks setuid ps, as an agent's may, unless `ps`.
 */
function marksWithPathPython(t, shimBody, { script, ps = false } = {}) {
  const { dir, signal } = reviewTask(t);
  const bin = mkdtempSync(path.join(tmpdir(), 'pyenv-shims-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const used = path.join(bin, 'used');
  writeFileSync(path.join(bin, 'python3'), `#!/bin/bash\ntouch '${used}'\n${shimBody}\n`, {
    mode: 0o755,
  });
  const rewind = path.join(bin, 'rewind.cjs');
  writeFileSync(
    rewind,
    `const fs = require('node:fs');
const file = 'REVIEW-SIGNAL.json';
const ledger = JSON.parse(fs.readFileSync(file, 'utf8'));
for (const e of ledger.checklistTiming.events)
  e.checkedAt = new Date(Date.parse(e.checkedAt) - 10000).toISOString();
fs.writeFileSync(file, JSON.stringify(ledger, null, 2) + '\\n');
`,
  );
  const hidden = FIXED_PYTHONS.map((file) => `(literal ${JSON.stringify(file)})`).join(' ');
  const allowPs = ps ? '(allow process-exec (with no-sandbox) (literal "/bin/ps"))' : '';
  const profile = `(version 1)(allow default)(deny file-read* ${hidden})${allowPs}`;
  // Mark 2 runs only when mark 1 and the rewind both succeeded.
  const paced = `./mark 1 && ${JSON.stringify(process.execPath)} ${JSON.stringify(rewind)} && ./mark 2`;
  const run = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, 'bash', '-c', script ?? paced], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` },
  });
  return { run, signal: signal(), rows: markedRows(signal()), used: existsSync(used) };
}

/** A real interpreter the sandbox leaves visible, or null: a fixed path may be a link to it. */
function visiblePython() {
  const hidden = FIXED_PYTHONS.filter((file) => existsSync(file)).map((file) => realpathSync(file));
  const found = usablePython();
  const backing = found && realpathSync(found);
  return backing && !hidden.includes(backing) ? backing : null;
}

const macOnly = { skip: process.platform !== 'darwin' && 'KERN_PROCARGS2 is macOS only' };

test(
  'two paced marks from one command are refused with a python3 found only on PATH',
  macOnly,
  (t) => {
    const backing = visiblePython();
    if (!backing) return t.skip('no python3 outside the hidden fixed paths');
    const result = marksWithPathPython(t, `exec '${backing}' "$@"`);
    assert.match(result.run.stderr, /step 2 comes from the same command that marked step 1/);
    assert.deepEqual(result.rows, [1]);
    assert.ok(result.used, 'the PATH python3 was not used');
  },
);

test('a PATH python3 that fails its lookup leaves marks to the pace rule', macOnly, (t) => {
  // A stalled or broken shim: discovery fails, so the caller is unclassified, not a crash. The
  // shim is the only python3 this case meets, so it also runs on a Mac whose python is broken.
  const result = marksWithPathPython(t, 'exit 3');
  assert.equal(result.run.status, 0, result.run.stderr);
  assert.deepEqual(result.rows, [1, 2]);
  // A shim that stalls instead (ETIMEDOUT) takes the same branch; it needs the full 15 s budget,
  // so no test waits for it.
  assert.ok(result.used, 'the PATH python3 was not asked');
});

// Starting python is most of a mark's cost on macOS, so only a shell's arguments are worth it: a
// runner that execs the mark leaves the agent itself as the parent, and `start` ticks no row.
test('a mark run by a program, or that ticks no row, starts no python', macOnly, (t) => {
  const agent = "require('node:child_process').spawnSync('./mark', ['1'], { stdio: 'inherit' })";
  const script = `./mark start && ${JSON.stringify(process.execPath)} -e ${JSON.stringify(agent)}`;
  const result = marksWithPathPython(t, 'exit 3', { script, ps: true });
  assert.deepEqual(result.rows, [1], result.run.stderr);
  assert.ok(result.signal.checklistTiming.events[0].caller > 1, 'the caller is recorded');
  assert.equal(result.used, false, 'a python3 was started');
});

test('shell arguments: a path option value is one argument', () => {
  const rc = '/home/dev/.bashrc local';
  assert.equal(shellRunsOneCommand(['bash', '--rcfile', rc, '-i']), false);
  assert.equal(shellRunsOneCommand(['bash', '--rcfile', rc]), false);
  assert.equal(shellRunsOneCommand(['bash', '--rcfile', rc, '-c', './mark 1']), true);
  assert.equal(shellRunsOneCommand(['bash', '--rcfile', rc, 'review.sh']), true);
  assert.equal(shellRunsOneCommand(['bash', '--init-file', '/Volumes/Work - Backup/rc']), false);
  assert.equal(shellRunsOneCommand(['bash', '-o', 'pipefail']), false);
  assert.equal(shellRunsOneCommand(['bash', '-o', 'pipefail', '-c', './mark 1']), true);
  assert.equal(shellRunsOneCommand(['bash', '/tmp/my review.sh']), true);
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
      caller: { caller: 200, matches: [200] },
      complete: false,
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
