// ADR-080 A4.1 in a real git workspace, with a real runner process and the real `mark` command.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { NATIVE_SESSION_TASK_ROOT } from '@farmslot/protocol/node/farm-paths';

import { gitIn, setup, until } from './durability.test-support.js';
import { NativeSessionManager } from './manager.js';
import { attachSessionTask, readSessionTask } from './session-task.js';
import { SESSION_TASK_DIR_ENV } from './session-task-dir.js';

const CHECKLIST = '# Plan\n\n- [x] Reproduce the bug\n- [ ] Fix it\n';
const SESSION = '11111111-1111-4111-8111-111111111111';
const session = (cwd: string, extra: { workerManaged?: boolean } = {}) => ({
  id: SESSION,
  cwd,
  generation: 'gen-1',
  ...extra,
});
const inline = (extra: Record<string, unknown> = {}) => ({
  sessionId: SESSION,
  source: 'inline',
  checklist: CHECKLIST,
  ...extra,
});

function workspace(t: { after(fn: () => void): void }) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'session-task-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = gitIn(cwd);
  git('init', '-q');
  return { cwd, git };
}

test('an attached checklist is bound to the next generation, and mark records its steps', async () => {
  const fixture = setup();
  const inherited = process.env[SESSION_TASK_DIR_ENV];
  // The host may itself run inside a managed run: its task must never reach a chat.
  process.env[SESSION_TASK_DIR_ENV] = '/a-run-of-someone-else';
  const executable = join(fixture.cwd, 'codex');
  const seen = join(fixture.cwd, 'task-dir');
  writeFileSync(
    executable,
    readFileSync(executable, 'utf8').replace(
      "const fs = require('node:fs');",
      `const fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(seen)}, process.env.${SESSION_TASK_DIR_ENV} ?? 'none');`,
    ),
  );
  const manager = new NativeSessionManager(fixture.root);
  try {
    const first = await manager.create('owner', { runner: 'codex', cwd: fixture.cwd });
    assert.equal(readFileSync(seen, 'utf8'), 'none');

    const attached = await attachSessionTask(first, { ...inline(), sessionId: first.id });
    assert.equal(attached.attachedGeneration, first.generation);
    assert.equal(attached.boundGeneration, undefined, 'the live process cannot have it yet');
    assert.deepEqual(
      attached.steps.map((step) => step.checked),
      [false, false],
      'earlier results are never attached',
    );

    await manager.close('owner', first.id);
    const resumed = await manager.create('owner', {
      runner: 'codex',
      cwd: fixture.cwd,
      resumeSessionId: first.nativeSessionId,
    });
    assert.equal(resumed.id, first.id);
    assert.notEqual(resumed.generation, first.generation);
    const dir = readFileSync(seen, 'utf8');
    assert.equal(
      realpathSync(dir),
      join(realpathSync(fixture.cwd), NATIVE_SESSION_TASK_ROOT, first.id),
    );
    assert.equal(
      (await readSessionTask(fixture.cwd, first.id))?.boundGeneration,
      resumed.generation,
    );

    const env = { ...process.env, [SESSION_TASK_DIR_ENV]: dir };
    for (const argument of ['start', '1'])
      execFileSync(join(dir, 'mark'), [argument], { cwd: fixture.cwd, env, stdio: 'pipe' });
    const marked = await readSessionTask(fixture.cwd, first.id);
    assert.deepEqual(
      marked?.steps.map((step) => step.checked),
      [true, false],
    );
    assert.ok(marked?.signal, 'mark wrote its signal');
  } finally {
    for (const live of manager.list('owner')) await manager.close('owner', live.id);
    if (inherited === undefined) delete process.env[SESSION_TASK_DIR_ENV];
    else process.env[SESSION_TASK_DIR_ENV] = inherited;
    fixture.restore();
  }
});

test('progress of a running chat is reported, its logs are not, and an ended one is left alone', async () => {
  const fixture = setup();
  const manager = new NativeSessionManager(fixture.root);
  const revision = () => readFileSync(join(fixture.root, 'metadata.json'), 'utf8');
  // Longer than the settle time and the delay of a file event.
  const quiet = () => new Promise((resolve) => setTimeout(resolve, 600));
  const start = (resumeSessionId?: string) =>
    manager.create('owner', { runner: 'codex', cwd: fixture.cwd, resumeSessionId });
  try {
    const first = await start();
    await attachSessionTask(first, { ...inline(), sessionId: first.id });
    await manager.close('owner', first.id);
    const live = await start(first.nativeSessionId);
    const dir = join(fixture.cwd, NATIVE_SESSION_TASK_ROOT, first.id);
    // As `mark` and the engine write: a new file renamed over the old one.
    const replace = (file: string, text: string) => {
      writeFileSync(join(dir, `${file}.tmp`), text);
      renameSync(join(dir, `${file}.tmp`), join(dir, file));
    };
    const tick = (done: string) => replace('CHECKLIST.md', `- [${done}] One\n`);
    await quiet();

    const before = revision();
    for (let line = 0; line < 5; line += 1)
      writeFileSync(join(dir, 'artifacts/build.log'), `${line}\n`, { flag: 'a' });
    await quiet();
    assert.equal(revision(), before, 'a log is not progress');
    for (const write of [
      () => tick('x'),
      () => tick(' '),
      () => replace('artifacts/acceptance-status.json', '{}'),
    ]) {
      const last = revision();
      write();
      await until(() => revision() !== last);
      await quiet();
    }

    // The runner goes away by itself: nothing closes this chat.
    process.kill(live.processPid!, 'SIGKILL');
    await until(() => manager.list('owner', live.id)[0]?.processStopped === true);
    await quiet();
    const ended = revision();
    tick(' ');
    await quiet();
    assert.equal(revision(), ended, 'an ended chat is no longer watched');
    assert.deepEqual(manager.list('someone-else', live.id), []);
    assert.deepEqual(manager.list('owner', SESSION), [], 'one row is asked for, not all');
  } finally {
    for (const open of manager.list('owner')) await manager.close('owner', open.id);
    fixture.restore();
  }
});

test('the task stays out of git, has no completion gate, and leaves verdicts to the engine', async (t) => {
  const { cwd, git } = workspace(t);
  const nested = join(cwd, 'packages', 'app');
  mkdirSync(nested, { recursive: true });
  const criteria = ['The total is right'];
  const task = await attachSessionTask(session(nested), inline({ acceptanceCriteria: criteria }));
  assert.deepEqual(
    task.criteria.map(({ text, verdict }) => [text, verdict]),
    [['The total is right', null]],
  );
  assert.equal(git('status', '--porcelain', '--untracked-files=all'), '');
  const dir = join(nested, NATIVE_SESSION_TASK_ROOT, SESSION);
  assert.equal(existsSync(join(dir, 'inputs/worker-terminal-contract.json')), false);

  const exclude = join(cwd, '.git/info/exclude');
  const before = readFileSync(exclude, 'utf8');
  assert.deepEqual(
    (await attachSessionTask(session(nested), inline({ acceptanceCriteria: criteria }))).attachedAt,
    task.attachedAt,
    'the same attach again changes nothing',
  );
  assert.equal(readFileSync(exclude, 'utf8'), before);
  await assert.rejects(
    attachSessionTask(session(nested), inline({ checklist: '- [ ] Something else' })),
    /already has a task/,
  );
});

test('a task is refused for a run worker and through a link out of the workspace', async (t) => {
  const { cwd } = workspace(t);
  await assert.rejects(
    attachSessionTask(session(cwd, { workerManaged: true }), inline()),
    /already has its own task/,
  );
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'session-task-outside-')));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  symlinkSync(outside, join(cwd, '.farmslot'));
  await assert.rejects(attachSessionTask(session(cwd), inline()), /is a link/);
  assert.equal(existsSync(join(outside, 'session-task')), false);
});

test('a git exclude file that is a link is never written through', async (t) => {
  const { cwd } = workspace(t);
  const shared = join(cwd, 'shared-ignore');
  writeFileSync(shared, 'node_modules\n');
  const exclude = join(cwd, '.git/info/exclude');
  rmSync(exclude, { force: true });
  symlinkSync(shared, exclude);
  await assert.rejects(attachSessionTask(session(cwd), inline()), /is a link to a shared file/);
  // A linked `info` directory leads to the same shared file.
  const elsewhere = join(cwd, 'shared-info');
  mkdirSync(elsewhere);
  symlinkSync(shared, join(elsewhere, 'exclude'));
  rmSync(join(cwd, '.git/info'), { recursive: true });
  writeFileSync(join(elsewhere, 'other'), '');
  symlinkSync(elsewhere, join(cwd, '.git/info'));
  rmSync(join(elsewhere, 'exclude'));
  await assert.rejects(attachSessionTask(session(cwd), inline()), /is a link to a shared file/);
  assert.equal(existsSync(join(elsewhere, 'exclude')), false);
  symlinkSync(shared, join(elsewhere, 'exclude'));
  assert.equal(readFileSync(shared, 'utf8'), 'node_modules\n');
  assert.equal(existsSync(join(cwd, NATIVE_SESSION_TASK_ROOT, SESSION)), false);

  // With the line added by the owner of that file, there is nothing left to write.
  writeFileSync(shared, `node_modules\n**/${NATIVE_SESSION_TASK_ROOT}/\n`);
  await attachSessionTask(session(cwd), inline());
});

test('a skill source is a skill installed in the workspace, and no other path', async (t) => {
  const { cwd } = workspace(t);
  const skill = join(cwd, '.agents/skills/triage');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), '---\nname: triage\n---\n1. Read\n');
  writeFileSync(join(skill, 'CHECKLIST.md'), '- [ ] Read the report\n');
  const elsewhere = join(cwd, 'notes');
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, 'SKILL.md'), '- [ ] Not installed\n');

  for (const source of ['notes', '.agents/skills/../../notes', '/etc'])
    await assert.rejects(
      attachSessionTask(session(cwd), { sessionId: SESSION, source }),
      /not a skill installed/,
      source,
    );
  const task = await attachSessionTask(session(cwd), {
    sessionId: SESSION,
    source: '.agents/skills/triage',
  });
  assert.deepEqual(
    task.steps.map((step) => step.text),
    ['Read the report'],
  );
});
