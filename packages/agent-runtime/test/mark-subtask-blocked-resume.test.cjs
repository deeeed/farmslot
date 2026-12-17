const { test } = require('node:test');
const {
  makeTask,
  assert,
  mark,
  childSignal,
  assertChildStatusAllowed,
  parentSignal,
  existsSync,
  path,
} = require('./mark-subtask.test-support.cjs');

// ---------------------------------------------------------------------------
// 2. blocked → resume, and the child's freedom from the flow terminal contract.
{
  const dir = makeTask();
  assert.equal(mark(dir, 'start').status, 0);
  // A child on step 2 claims the work reached it, so step 1 is done first
  // (ADR-064 Amendment 7).
  assert.equal(mark(dir, '1').status, 0);
  assert.equal(
    mark(dir, 'sub', 'start', 'perps-review', '--step', '2', '--from', 'skill.md').status,
    0,
  );

  let refused = mark(dir, 'sub', 'perps-review', 'blocked');
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /sub blocked requires --reason/);

  const blocked = mark(dir, 'sub', 'perps-review', 'blocked', '--reason', 'skill needs the diff');
  assert.equal(blocked.status, 0, blocked.stderr);
  let child = childSignal(dir, 'perps-review');
  assert.equal(child.status, 'blocked');
  assert.equal(child.outcome, 'partial');
  assert.equal(child.disposition, 'blocked');
  assert.equal(child.reason, 'skill needs the diff');
  assertChildStatusAllowed(child);
  let parent = parentSignal(dir);
  assert.equal(parent.status, 'blocked');
  assert.equal(parent.outcome, 'partial');
  assert.equal(parent.disposition, 'blocked');
  assert.equal(parent.reason, 'subtask perps-review: skill needs the diff');
  assert.equal(parent.step, '2. Review the diff against the review skill');

  // A blocked child keeps ownership: it is terminal for the run, not settled.
  refused = mark(dir, '2');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /step 2 is owned by subtask perps-review/);
  // The parent may still report blocked itself.
  const parentBlocked = mark(dir, 'blocked', '--reason', 'waiting on the child');
  assert.equal(parentBlocked.status, 0, parentBlocked.stderr);

  // Resuming the child restores running on both signals.
  const resumed = mark(dir, 'sub', 'perps-review', '1');
  assert.equal(resumed.status, 0, resumed.stderr);
  child = childSignal(dir, 'perps-review');
  assert.equal(child.status, 'running');
  assert.equal(child.reason, undefined, 'the blocked reason does not survive the resume');
  parent = parentSignal(dir);
  assert.equal(parent.status, 'running');
  assert.equal(parent.reason, undefined);
  assert.equal(parent.step, '2. Review the diff against the review skill');

  // A child has NO flow terminal contract: no learnings.md, no pr-description.md,
  // no artifact-contract run — completing the child still succeeds.
  assert.ok(!existsSync(path.join(dir, 'artifacts', 'learnings.md')));
  const completed = mark(dir, 'sub', 'perps-review', 'complete', '--mark-last');
  assert.equal(completed.status, 0, completed.stderr);
  assert.equal(childSignal(dir, 'perps-review').status, 'complete');
  assert.equal(childSignal(dir, 'perps-review').evidence, undefined);
}

// ---------------------------------------------------------------------------
// 3. An open registered child holds its step open without blocking the next one
// (a domain review stays open past CI), and completion still waits on it.
test('an open registered child lets the next step be marked; complete still refuses', () => {
  const dir = makeTask();
  assert.equal(mark(dir, '1').status, 0);
  assert.equal(mark(dir, 'sub', 'start', 'review', '--step', '2', '--from', 'skill.md').status, 0);
  const next = mark(dir, '3');
  assert.equal(next.status, 0, next.stderr);
  const refused = mark(dir, 'complete');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /cannot complete while a subtask is open: review \(running\)/);
});

test('a gap without an open child still refuses the next step', () => {
  const dir = makeTask();
  assert.equal(mark(dir, '1').status, 0);
  const refused = mark(dir, '3');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /step 3 cannot be marked while step 2 .* is unchecked/);
});

test('an open registered child lets a later step take its own child', () => {
  const dir = makeTask();
  assert.equal(mark(dir, '1').status, 0);
  assert.equal(mark(dir, 'sub', 'start', 'review', '--step', '2', '--from', 'skill.md').status, 0);
  const nested = mark(dir, 'sub', 'start', 'ship', '--step', '3', '--from', 'inline:- [ ] one\n');
  assert.equal(nested.status, 0, nested.stderr);
});

test('a blocked child holds no step open for a later child', () => {
  const dir = makeTask();
  assert.equal(mark(dir, '1').status, 0);
  assert.equal(mark(dir, 'sub', 'start', 'review', '--step', '2', '--from', 'skill.md').status, 0);
  assert.equal(mark(dir, 'sub', 'review', 'blocked', '--reason', 'needs the diff').status, 0);
  const refused = mark(dir, 'sub', 'start', 'ship', '--step', '3', '--from', 'inline:- [ ] one\n');
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /step 3 cannot take a child while step 2 .* is unchecked/);
});

test('a sibling that advances or completes keeps the parent blocked on a blocked child', () => {
  const dir = makeTask();
  assert.equal(mark(dir, '1').status, 0);
  assert.equal(mark(dir, 'sub', 'start', 'review', '--step', '2', '--from', 'skill.md').status, 0);
  const rows = 'inline:- [ ] **1. one**\n- [ ] **2. two**\n';
  assert.equal(mark(dir, 'sub', 'start', 'ship', '--step', '3', '--from', rows).status, 0);
  assert.equal(mark(dir, 'sub', 'review', 'blocked', '--reason', 'needs the diff').status, 0);
  const held = { status: 'blocked', reason: 'subtask review: needs the diff' };
  const parentHeld = () => {
    const parent = parentSignal(dir);
    assert.deepEqual({ status: parent.status, reason: parent.reason }, held);
    assert.equal(parent.disposition, 'blocked');
    assert.equal(childSignal(dir, 'review').status, 'blocked');
  };
  parentHeld();
  const advanced = mark(dir, 'sub', 'ship', '1');
  assert.equal(advanced.status, 0, advanced.stderr);
  parentHeld();
  const completed = mark(dir, 'sub', 'ship', 'complete', '--rows', '2');
  assert.equal(completed.status, 0, completed.stderr);
  parentHeld();
  const ticked = parentSignal(dir).checklistTiming.events.map((event) => event.stepNumber);
  assert.ok(ticked.includes(3), 'the completed sibling still ticks its parent step');
});

test('a parent resumed past a blocked child stays blocked on that child, not a cleared reason', () => {
  const dir = makeTask();
  assert.equal(mark(dir, '1').status, 0);
  assert.equal(mark(dir, 'sub', 'start', 'review', '--step', '2', '--from', 'skill.md').status, 0);
  const rows = 'inline:- [ ] **1. one**\n- [ ] **2. two**\n';
  assert.equal(mark(dir, 'sub', 'start', 'ship', '--step', '3', '--from', rows).status, 0);
  assert.equal(mark(dir, 'sub', 'review', 'blocked', '--reason', 'needs the diff').status, 0);
  const resumed = mark(dir, 'start');
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(parentSignal(dir).status, 'running');
  const completed = mark(dir, 'sub', 'ship', 'complete', '--rows', '1-2');
  assert.equal(completed.status, 0, completed.stderr);
  const parent = parentSignal(dir);
  assert.equal(parent.status, 'blocked');
  assert.equal(parent.reason, 'subtask review: needs the diff');
});

test('a step a blocked child owns names the child resume command, not complete', () => {
  const dir = makeTask();
  assert.equal(mark(dir, '1').status, 0);
  assert.equal(mark(dir, 'sub', 'start', 'review', '--step', '2', '--from', 'skill.md').status, 0);
  assert.equal(mark(dir, 'sub', 'review', 'blocked', '--reason', 'needs the diff').status, 0);
  const refused = mark(dir, '2');
  assert.equal(refused.status, 1);
  assert.match(
    refused.stderr,
    /step 2 is owned by subtask review, blocked \(needs the diff\); resume it with \.\/mark sub review <rows>, then \.\/mark sub review complete/,
  );
});
