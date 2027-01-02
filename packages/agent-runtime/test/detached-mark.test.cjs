const { execFile } = require('node:child_process');

const {
  assert,
  fs,
  os,
  path,
  spawnSync,
  test,
  commit,
  fixture,
  mark,
} = require('./deterministic-checks.test-support.cjs');
const { eslintWarnings } = require('../scripts/deterministic-mark.cjs');

const run = (dir, ...args) =>
  spawnSync(process.execPath, [mark, dir, ...args], { cwd: dir, encoding: 'utf8' });
const start = (dir, ...args) =>
  new Promise((resolve) => {
    execFile(process.execPath, [mark, dir, ...args], { cwd: dir }, (error, stdout, stderr) =>
      resolve({ status: error ? error.code : 0, stdout, stderr }),
    );
  });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const box = (dir) => fs.readFileSync(path.join(dir, 'CHECKLIST.md'), 'utf8');

function parseRunningStatus(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed?.state === 'running' ? parsed : null;
  } catch {
    return null;
  }
}

async function settled(dir) {
  // A ceiling for a loaded machine; a run settles as soon as its command ends.
  for (const deadline = Date.now() + 30_000; ; await sleep(50)) {
    const status = run(dir, 'status', '1');
    if (status.status !== 0 || !parseRunningStatus(status.stdout)) return status;
    assert.ok(Date.now() < deadline, status.stdout);
  }
}

/** A command that prints, then waits for the test to open its gate. */
function gated(t) {
  const gate = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'));
  const open = () => fs.rmSync(gate, { recursive: true, force: true });
  // Also when a test fails, so no command is left waiting.
  t.after(open);
  const made = fixture(t, `printf "checking\\n"; while [ -d "${gate}" ]; do sleep 0.05; done`);
  commit(made.root, 'fixture');
  assert.equal(run(made.dir, 'start').status, 0);
  return { ...made, open };
}

test('a detached mark outlives its caller, and status follows it to the tick', async (t) => {
  const { dir, open } = gated(t);
  const started = run(dir, '1', '--detach');
  assert.equal(started.status, 0, started.stderr);
  assert.match(started.stdout, /running detached; read it with \S+\/mark status 1/);
  const status = run(dir, 'status', '1');
  assert.equal(status.status, 0, status.stdout + status.stderr);
  const running = parseRunningStatus(status.stdout);
  assert.ok(running, status.stdout);
  assert.equal(running.state, 'running');
  assert.equal(running.step, 1);
  assert.equal(running.checklist, 'CHECKLIST.md');
  assert.equal(typeof running.pid, 'number');
  assert.equal(typeof running.elapsedSeconds, 'number');
  assert.deepEqual(running.tail, ['checking']);
  // A second request joins the run in progress instead of starting the command again.
  assert.match(run(dir, '1', '--detach').stdout, /already being marked/);
  const foreground = run(dir, '1');
  assert.equal(foreground.status, 1);
  assert.match(foreground.stderr, /already being marked by another process/);

  fs.appendFileSync(path.join(dir, 'CHECKLIST.md'), '\nA note added meanwhile.\n');
  open();
  const done = await settled(dir);
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.match(done.stdout, /marked 1: CI parity/);
  assert.match(box(dir), /- \[x\] CI parity[^]*A note added meanwhile\./);
  // Top-level deterministic-checks/*.log contains only receipt logs, never .mark.log.
  const checkDir = path.join(dir, 'artifacts/deterministic-checks/CHECKLIST.md');
  const topLevelLogs = fs.readdirSync(checkDir).filter((name) => name.endsWith('.log'));
  assert.equal(topLevelLogs.length, 1, topLevelLogs.join(', '));
  assert.ok(!topLevelLogs.some((name) => name.endsWith('.mark.log')), topLevelLogs.join(', '));
});

test('mark wait N --timeout blocks until completion or returns running JSON on timeout', async (t) => {
  const { dir, open } = gated(t);
  assert.equal(run(dir, '1', '--detach').status, 0);
  const timedOut = run(dir, 'wait', '1', '--timeout', '0.1');
  assert.equal(timedOut.status, 0, timedOut.stderr);
  const parsedTimeout = parseRunningStatus(timedOut.stdout);
  assert.ok(parsedTimeout, timedOut.stdout);
  assert.equal(parsedTimeout.timedOut, true);
  assert.equal(parsedTimeout.step, 1);

  setTimeout(open, 100);
  const waited = await start(dir, 'wait', '1', '--timeout', '15');
  assert.equal(waited.status, 0, waited.stdout + waited.stderr);
  assert.match(waited.stdout, /marked 1: CI parity/);
  assert.match(box(dir), /- \[x\] CI parity/);

  // Operator `mark wait --who ... --reason ...` stays distinct from detached step wait.
  const opWait = run(dir, 'wait', '--who', 'operator', '--reason', 'Need approval');
  assert.equal(opWait.status, 0, opWait.stderr);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(dir, 'SIGNAL.json'), 'utf8')).waitingForOperator?.who,
    'operator',
  );
  assert.equal(run(dir, 'wait', '1', '--timeout', '0').status, 2);
  assert.equal(run(dir, 'wait', '1', '--bogus').status, 2);
});

test('a detached mark does not reopen a run that ended meanwhile', async (t) => {
  const { dir, open } = gated(t);
  assert.equal(run(dir, '1', '--detach').status, 0);
  assert.equal(run(dir, 'blocked', '--reason', 'stopped').status, 0);
  open();
  const done = await settled(dir);
  assert.equal(done.status, 1);
  assert.match(done.stdout, /the run ended \(status=blocked\)[^]*the step was not marked/);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(dir, 'SIGNAL.json'), 'utf8')).status,
    'blocked',
  );
  assert.match(box(dir), /- \[ \] CI parity/);
});

test('a detached mark does not credit the attempt that replaced its own', async (t) => {
  const { dir, open } = gated(t);
  assert.equal(run(dir, '1', '--detach').status, 0);
  assert.equal(run(dir, 'blocked', '--reason', 'stopped').status, 0);
  assert.equal(run(dir, 'start').status, 0);
  open();
  const done = await settled(dir);
  assert.equal(done.status, 1);
  assert.match(done.stdout, /a new attempt started while the command of step 1 ran/);
  assert.match(box(dir), /- \[ \] CI parity/);
});

test('simultaneous detached marks run the command once', async (t) => {
  const { root, dir } = fixture(t, 'echo ran >> runs.log; sleep 1');
  fs.writeFileSync(path.join(root, '.gitignore'), 'runs.log\n.task/\n');
  commit(root, 'fixture');
  run(dir, 'start');
  const starts = await Promise.all([1, 2, 3].map(() => start(dir, '1', '--detach')));
  assert.deepEqual(
    starts.map(({ status }) => status),
    [0, 0, 0],
    JSON.stringify(starts),
  );
  assert.equal((await settled(dir)).status, 0);
  assert.equal(fs.readFileSync(path.join(root, 'runs.log'), 'utf8'), 'ran\n');
});

test('a detached command that fails leaves its step open and says why', async (t) => {
  const { root, dir } = fixture(t, 'test -e fixed || { printf "lint failed\\n"; exit 7; }');
  commit(root, 'fixture');
  run(dir, 'start');
  run(dir, '1', '--detach');
  const failed = await settled(dir);
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /exit 7/);
  assert.match(box(dir), /- \[ \] CI parity/);
  // Marked in the foreground since, the step no longer stands as that run left it.
  fs.writeFileSync(path.join(root, 'fixed'), '');
  commit(root, 'fix');
  assert.equal(run(dir, '1').status, 0);
  assert.equal(run(dir, 'status', '1').status, 0);
});

test('a killed detached run is reported as stopped, not as running', async (t) => {
  const { dir } = gated(t);
  run(dir, '1', '--detach');
  const job = path.join(dir, 'artifacts/deterministic-checks/CHECKLIST.md/1.detached.json');
  process.kill(JSON.parse(fs.readFileSync(job, 'utf8')).pid, 'SIGKILL');
  const status = await settled(dir);
  assert.equal(status.status, 1);
  assert.match(status.stderr, /stopped without a result; start it again with \S+\/mark 1 --detach/);
});

test('--detach and status refuse what they cannot do', (t) => {
  const { dir } = fixture(t);
  fs.writeFileSync(path.join(dir, 'TASK.md'), '- [ ] Read the task\n');
  const plain = run(dir, '--checklist', 'TASK.md', '1', '--detach');
  assert.equal(plain.status, 2);
  assert.match(plain.stderr, /runs no command/);
  for (const args of [['status'], ['status', 'x'], ['start', '--detach']])
    assert.equal(run(dir, ...args).status, 2, args.join(' '));
  assert.match(run(dir, 'status', '1').stdout, /not marked/);
});

const LOG = `
/repo/app/Foo.tsx
  12:5  warning  Use the design system  component-view/no-raw-view
  14:1  \u001b[33mwarning\u001b[39m  Use  two  spaces  component-view/no-raw-view
  20:9  error    Missing semicolon      semi

/repo/app/Bar.tsx
  3:7  warning  Unexpected any. Specify a type  @typescript-eslint/no-explicit-any

✖ 4 problems (1 error, 3 warnings)
`;

test('the mark names the ESLint warnings of a passing check, also when its receipt is reused', (t) => {
  assert.deepEqual(eslintWarnings(LOG), [
    {
      rule: 'component-view/no-raw-view',
      places: ['/repo/app/Foo.tsx:12:5', '/repo/app/Foo.tsx:14:1'],
    },
    { rule: '@typescript-eslint/no-explicit-any', places: ['/repo/app/Bar.tsx:3:7'] },
  ]);
  const { root, invoke } = fixture(t, 'cat lint.log');
  fs.writeFileSync(path.join(root, 'lint.log'), LOG);
  commit(root, 'fixture');
  for (const pass of ['run', 'reused']) {
    const marked = invoke();
    assert.equal(marked.status, 0, marked.stderr);
    assert.match(
      marked.stdout,
      /ESLint warnings: 3 \(component-view\/no-raw-view: 2, @typescript-eslint\/no-explicit-any: 1\)\n {2}\/repo\/app\/Foo\.tsx:12:5/,
      pass,
    );
  }
});
