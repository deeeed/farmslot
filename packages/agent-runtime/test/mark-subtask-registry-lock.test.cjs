// `mark sub start` serializes the shared registry: parallel reviewer lanes register
// children in one task directory, and an unserialized read-replace of
// subtasks/index.json kept only the last writer's units. The lock is a directory
// beside subtasks/ holding one file named by its owner's token.
const { spawn, spawnSync } = require('node:child_process');
const { lstatSync, mkdirSync, rmSync } = require('node:fs');
const test = require('node:test');

const {
  assert,
  existsSync,
  index,
  makeTask,
  mark,
  path,
  readFileSync,
  sha256,
  writeFileSync,
} = require('./mark-subtask.test-support.cjs');

const engine = path.join(__dirname, '..', 'scripts', 'mark-checklist-step.cjs');
const LANES = 12;
const laneChecklist = '# Review\n\n## Checklist\n\n- [ ] **1. Domain review**\n';
const childSource = 'inline:## Rows\n\n- [ ] **1. Row**\n';

function startLane(dir, lane) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        engine,
        dir,
        'sub',
        'start',
        `lane-${lane}`,
        '--step',
        '1',
        '--checklist',
        `REVIEW.lane-${lane}.md`,
        '--from',
        childSource,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('close', (status) => resolve({ status, output }));
  });
}

function lockPath(dir) {
  return path.join(dir, '.subtask-registry.lock');
}

function lockExists(dir) {
  try {
    lstatSync(lockPath(dir));
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function laneTask() {
  const dir = makeTask();
  for (let lane = 0; lane < LANES; lane += 1)
    writeFileSync(path.join(dir, `REVIEW.lane-${lane}.md`), laneChecklist);
  return dir;
}

async function startAllLanes(dir) {
  const started = await Promise.all(
    Array.from({ length: LANES }, (_, lane) => startLane(dir, lane)),
  );
  for (const { status, output } of started) assert.equal(status, 0, output);
  assert.deepEqual(
    index(dir)
      .units.map((unit) => unit.id)
      .sort(),
    Array.from({ length: LANES }, (_, lane) => `lane-${lane}`).sort(),
  );
  assert.equal(lockExists(dir), false);
}

test('lanes registering at once all keep their child and can finish it', async () => {
  const dir = laneTask();

  await startAllLanes(dir);

  for (let lane = 0; lane < LANES; lane += 1) {
    const done = mark(dir, 'sub', `lane-${lane}`, 'complete', '--mark-last');
    assert.equal(done.status, 0, done.stderr);
  }
});

function exitedPid() {
  return spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
    encoding: 'utf8',
  }).stdout;
}

test('lanes racing to clear a lock left by an exited mark all register', async () => {
  const dir = laneTask();
  mkdirSync(lockPath(dir));
  writeFileSync(path.join(lockPath(dir), `${exitedPid()}-killed-while-registering`), '');

  await startAllLanes(dir);
});

test('an empty lock left by a waiter killed while clearing it does not block', async () => {
  const dir = laneTask();
  // The clearer unlinked the dead owner's token, then died before removing the directory.
  mkdirSync(lockPath(dir));

  await startAllLanes(dir);
});

test('a lock that is not a registry directory is refused without touching the task', () => {
  const dir = makeTask();
  writeFileSync(path.join(dir, 'REVIEW.lane-0.md'), laneChecklist);
  writeFileSync(lockPath(dir), '');

  const started = mark(
    dir,
    'sub',
    'start',
    'lane-0',
    '--step',
    '1',
    '--checklist',
    'REVIEW.lane-0.md',
    '--from',
    childSource,
  );

  assert.notEqual(started.status, 0);
  assert.match(started.stderr + started.stdout, /is not a mark registry lock/);
  assert.equal(existsSync(path.join(dir, 'subtasks')), false);
});

test('a source whose digest differs from --sha256 is refused from the bytes mark read', () => {
  const dir = makeTask();
  assert.equal(mark(dir, 'start').status, 0);
  assert.equal(mark(dir, '1').status, 0);
  const expected = sha256(readFileSync(path.join(dir, 'skill.md'), 'utf8'));
  writeFileSync(
    path.join(dir, 'skill.md'),
    `${readFileSync(path.join(dir, 'skill.md'), 'utf8')}- [ ] **3. Added**\n`,
  );

  const refused = mark(
    dir,
    'sub',
    'start',
    'review',
    '--step',
    '2',
    '--from',
    'skill.md',
    '--sha256',
    expected,
  );

  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr + refused.stdout, /not the expected/);
  assert.equal(existsSync(path.join(dir, 'subtasks')), false);
  const current = sha256(readFileSync(path.join(dir, 'skill.md'), 'utf8'));
  const started = mark(
    dir,
    'sub',
    'start',
    'review',
    '--step',
    '2',
    '--from',
    'skill.md',
    '--sha256',
    current,
  );
  assert.equal(started.status, 0, started.stderr);
  assert.equal(index(dir).units[0].source.sha256, current);
});

test('a registration cut short before its checklist holds the parent step until the same start finishes it', () => {
  const dir = makeTask();
  assert.equal(mark(dir, 'start').status, 0);
  assert.equal(mark(dir, '1').status, 0);
  // The child checklist is the last write; a directory in its place makes that write fail.
  mkdirSync(path.join(dir, 'subtasks', 'review.md'), { recursive: true });

  const started = mark(dir, 'sub', 'start', 'review', '--step', '2', '--from', 'skill.md');
  const parent = mark(dir, '2');

  assert.notEqual(started.status, 0);
  assert.deepEqual(
    index(dir).units.map((unit) => unit.id),
    ['review'],
  );
  assert.notEqual(parent.status, 0);
  assert.match(parent.stderr + parent.stdout, /owned by subtask review/);

  // Once the write can succeed, the same start finishes the registration and the unit works.
  rmSync(path.join(dir, 'subtasks', 'review.md'), { recursive: true });
  const finished = mark(dir, 'sub', 'start', 'review', '--step', '2', '--from', 'skill.md');
  assert.equal(finished.status, 0, finished.stderr);
  assert.match(finished.stdout, /registration finished/);
  const done = mark(dir, 'sub', 'review', 'complete', '--rows', '1-2');
  assert.equal(done.status, 0, done.stderr);
  assert.match(readFileSync(path.join(dir, 'CHECKLIST.md'), 'utf8'), /- \[x\] \*\*2\./);
});
