// `mark sub start` serializes the shared registry: parallel reviewer lanes register
// children in one task directory, and an unserialized read-replace of
// subtasks/index.json kept only the last writer's units.
const { spawn, spawnSync } = require('node:child_process');
const { mkdirSync } = require('node:fs');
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

test('lanes registering at once all keep their child and can finish it', async () => {
  const dir = makeTask();
  for (let lane = 0; lane < LANES; lane += 1)
    writeFileSync(path.join(dir, `REVIEW.lane-${lane}.md`), laneChecklist);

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
  assert.equal(existsSync(path.join(dir, 'subtasks', 'index.json.lock')), false);
  for (let lane = 0; lane < LANES; lane += 1) {
    const done = mark(dir, 'sub', `lane-${lane}`, 'complete', '--mark-last');
    assert.equal(done.status, 0, done.stderr);
  }
});

test('a registry lock left by an exited mark is cleared', () => {
  const dir = makeTask();
  writeFileSync(path.join(dir, 'REVIEW.lane-0.md'), laneChecklist);
  const exited = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
    encoding: 'utf8',
  });
  const lock = path.join(dir, 'subtasks', 'index.json.lock');
  mkdirSync(path.dirname(lock), { recursive: true });
  writeFileSync(lock, `${exited.stdout}\n`);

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

  assert.equal(started.status, 0, started.stderr);
  assert.equal(existsSync(lock), false);
  assert.deepEqual(
    index(dir).units.map((unit) => unit.id),
    ['lane-0'],
  );
});
