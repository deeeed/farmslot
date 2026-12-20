import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { reconcileFarmslotTask, scrubWorkText } from './farmslot-adapter.js';
import { putWorkUnit, readWorkCollection, readWorkUnit } from './store.js';
import { question, temporaryDirectory } from './work.test-support.js';

const MARK = fileURLToPath(new URL('../../scripts/mark-checklist-step.cjs', import.meta.url));
const at = (second: number) => `2026-12-20T10:00:0${second}.000Z`;

function task(t: TestContext) {
  const taskDir = temporaryDirectory(t, 'observable-task-');
  const root = temporaryDirectory(t);
  writeFileSync(path.join(taskDir, 'TASK.md'), '# Fix the login redirect\n');
  const rows = (...checked: boolean[]) =>
    writeFileSync(
      path.join(taskDir, 'CHECKLIST.md'),
      `# Steps\n\n${checked.map((done, index) => `- [${done ? 'x' : ' '}] **${index + 1}. Step ${index + 1}** do it`).join('\n')}\n`,
    );
  const signal = (fields: object, events = 0) =>
    writeFileSync(
      path.join(taskDir, 'SIGNAL.json'),
      JSON.stringify({
        status: 'running',
        attemptId: 'attempt-1',
        timestamp: at(9),
        checklistTiming: {
          schemaVersion: 1,
          events: Array.from({ length: events }, (_, index) => ({
            stepNumber: index + 1,
            label: `Step ${index + 1}`,
            checkedAt: at(index + 1),
          })),
        },
        ...fields,
      }),
    );
  const options = { root, taskDir };
  return { taskDir, root, rows, signal, options, reconcile: () => reconcileFarmslotTask(options) };
}

describe('observable work Farmslot projection', () => {
  it('projects progress, an operator wait and completion into one unit', (t) => {
    const { rows, signal, reconcile } = task(t);
    rows(true, false, false);
    signal({}, 1);
    const created = reconcile();
    assert.equal(created.outcome, 'created');
    const { id } = created.snapshot!;
    assert.deepEqual(
      [created.snapshot!.producer, created.snapshot!.title, created.snapshot!.progressAt],
      ['io.farmslot.run', 'Fix the login redirect', Date.parse(at(1))],
    );
    assert.deepEqual(created.snapshot!.plan, { total: 3, done: 1, current: '2. Step 2' });
    assert.equal(reconcile().outcome, 'unchanged');
    const waitingForOperator = {
      who: 'arthur',
      reason: 'Approve /Users/someone/secret/plan.md at http://localhost:7777/x',
      since: at(8),
    };
    signal({ waitingForOperator }, 1);
    const waiting = reconcile().snapshot!;
    assert.deepEqual([waiting.id, waiting.state, waiting.seq], [id, 'blocked', 2]);
    assert.equal(waiting.note, 'Waiting for operator: Approve [path] at [REDACTED:local-url]/x');
    assert.equal(waiting.ask, undefined);
    signal({}, 1);
    assert.deepEqual(
      [reconcile().snapshot!.state, reconcile().snapshot!.note],
      ['running', undefined],
    );
    rows(true, true, true);
    signal({ status: 'complete' }, 3);
    const done = reconcile().snapshot!;
    assert.deepEqual([done.id, done.state, done.plan], [id, 'done', { total: 3, done: 3 }]);
    assert.equal(reconcile().outcome, 'unchanged');
  });

  it('corrects a projection a crash left stale even though work.json exists', (t) => {
    const { rows, signal, reconcile, root } = task(t);
    rows(true, false);
    signal({}, 1);
    const { id } = reconcile().snapshot!;
    // The worker marked the last row and finished; the projector died before it could follow.
    rows(true, true);
    signal({ status: 'done' }, 2);
    assert.equal(readWorkUnit(root, id).snapshot.state, 'running');
    const recovered = reconcile();
    assert.deepEqual([recovered.outcome, recovered.snapshot!.state], ['updated', 'done']);
    assert.equal(readWorkCollection(root).length, 1);
  });

  it('defers success while rows are unchecked, but not a failure or a no-change exit', (t) => {
    const deferred = task(t);
    deferred.rows(true, false);
    deferred.signal({}, 1);
    const { id } = deferred.reconcile().snapshot!;
    deferred.signal({ status: 'complete' }, 1);
    assert.equal(deferred.reconcile().outcome, 'deferred');
    assert.match(deferred.reconcile().reason!, /1 checklist row\(s\) are unchecked/);
    assert.deepEqual(
      [
        readWorkUnit(deferred.root, id).snapshot.state,
        readWorkUnit(deferred.root, id).snapshot.seq,
      ],
      ['running', 1],
    );
    for (const [fields, state] of [
      [{ status: 'failed', reason: 'Build broke' }, 'failed'],
      [{ status: 'complete', disposition: 'already_fixed' }, 'done'],
    ] as const) {
      const early = task(t);
      early.rows(true, false);
      early.signal(fields, 1);
      assert.equal(early.reconcile().snapshot!.state, state);
    }
  });

  it('starts a new unit for a new attempt, a reopened one and a corrupt projection', (t) => {
    const { rows, signal, reconcile, root } = task(t);
    rows(true);
    signal({ status: 'failed' }, 1);
    const first = reconcile().snapshot!;
    signal({ status: 'running' }, 1);
    const reopened = reconcile();
    assert.equal(reopened.outcome, 'created');
    assert.notEqual(reopened.snapshot!.id, first.id);
    assert.equal(readWorkUnit(root, first.id).snapshot.state, 'failed');
    signal({ attemptId: 'attempt-2' }, 1);
    const second = reconcile().snapshot!;
    assert.notEqual(second.id, reopened.snapshot!.id);
    writeFileSync(path.join(root, second.id, 'work.json'), '{');
    const replaced = reconcile();
    assert.equal(replaced.outcome, 'created');
    assert.notEqual(replaced.snapshot!.id, second.id);
  });

  it('leaves an open question to its owner and keeps fields it does not project', (t) => {
    const { rows, signal, reconcile, root } = task(t);
    rows(true, false);
    signal({}, 1);
    const { id } = reconcile().snapshot!;
    putWorkUnit(id, 1, { cost: { usd: 2, basis: 'metered' } }, { root });
    rows(true, true);
    signal({}, 2);
    assert.equal(reconcile().snapshot!.cost?.usd, 2);
    putWorkUnit(id, 3, question, { root });
    signal({ status: 'complete' }, 2);
    assert.match(reconcile().reason!, /question is open/);
    assert.equal(readWorkUnit(root, id).snapshot.seq, 4);
  });

  it('links a registered child to the unit of its parent attempt', (t) => {
    const { rows, taskDir, options, root } = task(t);
    rows(false);
    const mark = (...args: string[]) => {
      const result = spawnSync(process.execPath, [MARK, taskDir, ...args], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
    };
    mark('start');
    mark('sub', 'start', 'child', '--step', '1', '--from', 'inline:# Child\n\n- [ ] Look\n');
    const child = { ...options, subtask: 'child' };
    assert.match(reconcileFarmslotTask(child).reason!, /reconcile it first/);
    const parent = reconcileFarmslotTask(options).snapshot!;
    const projected = reconcileFarmslotTask(child).snapshot!;
    assert.deepEqual([projected.parent, projected.state], [parent.id, 'running']);
    mark('sub', 'child', 'complete', '--mark-last');
    assert.equal(reconcileFarmslotTask(child).snapshot!.state, 'done');
    // A settled child never closes its parent, and neither does one sharing its context name.
    assert.equal(readWorkUnit(root, parent.id).snapshot.state, 'running');
  });

  it('keeps a child apart from a parent context of the same name, and from an unborn parent', (t) => {
    const { rows, signal, options, taskDir, root } = task(t);
    rows(false);
    signal({ contextId: 'worker' });
    mkdirSync(path.join(taskDir, 'subtasks'));
    const child = (file: string, body: unknown) =>
      writeFileSync(
        path.join(taskDir, 'subtasks', file),
        typeof body === 'string' ? body : JSON.stringify(body),
      );
    const link = { checklist: 'CHECKLIST.md', stepNumber: 1 };
    child('index.json', { schemaVersion: 1, units: [{ id: 'worker', parent: link }] });
    child('worker.md', '# Child\n\n- [x] Look\n');
    child('worker-SIGNAL.json', {
      status: 'complete',
      attemptId: 'attempt-1',
      contextId: 'worker',
    });
    // The parent's projector reserved an id and died before its unit existed.
    const dying = {
      rename(from: string, to: string) {
        if (to.endsWith('work.json')) throw new Error('killed');
        renameSync(from, to);
      },
    };
    assert.throws(() => reconcileFarmslotTask({ ...options, io: dying }), { exitCode: 5 });
    const early = reconcileFarmslotTask({ ...options, subtask: 'worker' });
    assert.match(early.reason!, /reconcile it first/);
    const parent = reconcileFarmslotTask(options).snapshot!;
    const projected = reconcileFarmslotTask({ ...options, subtask: 'worker' }).snapshot!;
    assert.deepEqual([projected.state, projected.parent], ['done', parent.id]);
    assert.equal(readWorkUnit(root, parent.id).snapshot.state, 'running');
    // The parent failed and resumed; its closed unit is about to be replaced.
    signal({ contextId: 'worker', status: 'failed' });
    reconcileFarmslotTask(options);
    signal({ contextId: 'worker' });
    child('index.json', { schemaVersion: 1, units: [{ id: 'late', parent: link }] });
    child('late.md', '# Late\n\n- [ ] Look\n');
    child('late-SIGNAL.json', { status: 'running', attemptId: 'attempt-1', contextId: 'late' });
    const late = { ...options, subtask: 'late' };
    assert.match(reconcileFarmslotTask(late).reason!, /reconcile it first/);
    const reopened = reconcileFarmslotTask(options).snapshot!;
    assert.equal(reconcileFarmslotTask(late).snapshot!.parent, reopened.id);
  });

  it('follows the checklist the signal names and later corrections to its timing', (t) => {
    const { rows, signal, reconcile, taskDir } = task(t);
    rows(true, false);
    signal({}, 0);
    const first = reconcile().snapshot!;
    assert.equal(reconcile().outcome, 'unchanged');
    // `mark` ticked the row first and recorded its event a moment later.
    signal({}, 1);
    const corrected = reconcile();
    assert.deepEqual(
      [corrected.outcome, corrected.snapshot!.seq, corrected.snapshot!.progressAt],
      ['updated', first.seq + 1, Date.parse(at(1))],
    );
    const checklistTiming = { schemaVersion: 1, source: 'CHECKLIST.md', events: [] };
    signal({ status: 'complete', checklistTiming });
    rmSync(path.join(taskDir, 'CHECKLIST.md'));
    assert.match(reconcile().reason!, /no CHECKLIST.md/);
    const unusable = { ...checklistTiming, source: './CHECKLIST.md' };
    signal({ status: 'complete', checklistTiming: unusable });
    assert.match(reconcile().reason!, /no readable checklist/);
  });

  it('starts a new unit when an attempt fails, resumes and fails again unseen', (t) => {
    const { rows, signal, reconcile } = task(t);
    rows(true, false);
    signal({ status: 'failed', reason: 'First' }, 0);
    const first = reconcile().snapshot!;
    assert.equal(reconcile().outcome, 'unchanged');
    signal({ status: 'failed', reason: 'Second' }, 0);
    const second = reconcile().snapshot!;
    assert.notEqual(second.id, first.id);
    assert.deepEqual([second.note, reconcile().outcome], ['Second', 'unchanged']);
  });

  it('reads authority from regular files only', (t) => {
    const { rows, signal, reconcile, taskDir } = task(t);
    rows(false);
    signal({});
    const checklist = path.join(taskDir, 'CHECKLIST.md');
    rmSync(checklist);
    symlinkSync('/etc/hosts', checklist);
    assert.throws(reconcile, { exitCode: 2, message: /symbolic link/ });
    rmSync(checklist);
    execFileSync('mkfifo', [checklist]);
    assert.throws(reconcile, { exitCode: 2, message: /not a regular file/ });
  });

  it('waits for an authority and never writes one', (t) => {
    const { rows, signal, reconcile, taskDir } = task(t);
    assert.match(reconcile().reason!, /no SIGNAL.json/);
    rows(false);
    signal({ attemptId: undefined });
    assert.match(reconcile().reason!, /names no attempt/);
    signal({});
    const before = readFileSync(path.join(taskDir, 'SIGNAL.json'), 'utf8');
    reconcile();
    assert.equal(readFileSync(path.join(taskDir, 'SIGNAL.json'), 'utf8'), before);
    rmSync(path.join(taskDir, 'CHECKLIST.md'));
    rmSync(path.join(taskDir, 'TASK.md'));
    assert.match(reconcile().reason!, /no CHECKLIST.md/);
  });

  it('scrubs credentials, addresses and paths out of text people will see', () => {
    const token = `ghp_${'a1B2'.repeat(9)}`;
    const text = `Use ${token} from me@example.com\nin ~/notes or Bearer abc.def`;
    assert.equal(scrubWorkText(text, 512), 'Use [REDACTED] from [email] in [path] or [REDACTED]');
    assert.equal([...scrubWorkText('🧪'.repeat(200), 120)!].length, 120);
    assert.equal(scrubWorkText(' \n ', 120), undefined);
    const commands: [string, string][] = [
      ['Retry with --token Zx81Kq02Lm49Pw77Rt now', 'Retry with [REDACTED] now'],
      ['run x --db-password "a b" -v', 'run x [REDACTED] -v'],
      ['retry with access_token=Zx81Kq02Lm49Pw77Rt', 'retry with [REDACTED]'],
      ['the password is hunter2 ok', 'the [REDACTED] ok'],
      ['paste Zx81Kq02Lm49Pw77Rt here', 'paste [REDACTED] here'],
      ['Refresh the token in handleLoginRedirect', 'Refresh the token in handleLoginRedirect'],
    ];
    for (const [text, expected] of commands) assert.equal(scrubWorkText(text, 120), expected);
    // What redaction cannot take out cleanly is withheld whole.
    const key = `-----BEGIN PRIVATE KEY----- ${'MIIEvQIBADANBg '.repeat(3)}`;
    assert.equal(scrubWorkText(key, 120), undefined);
  });
});
