// `mark sub start` serializes the shared registry: parallel reviewer lanes register
// children in one task directory, and an unserialized read-replace of
// subtasks/index.json kept only the last writer's units. The lock is a symlink
// naming its owner, beside subtasks/.
const { spawn, spawnSync } = require('node:child_process');
const { lstatSync, mkdirSync, symlinkSync } = require('node:fs');
const test = require('node:test');

const {
  assert,
  existsSync,
  index,
  makeTask,
  mark,
  path,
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

test('lanes racing to clear a lock left by an exited mark all register', async () => {
  const dir = laneTask();
  const exited = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
    encoding: 'utf8',
  });
  symlinkSync(`${exited.stdout}:left-by-a-killed-mark`, lockPath(dir));

  await startAllLanes(dir);

  assert.equal(lockExists(dir) || existsSync(`${lockPath(dir)}.recover`), false);
});

test('a lock that is not a registry symlink is refused without touching the task', () => {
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

test('a registration cut short before its checklist leaves the parent step owned', () => {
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
});
