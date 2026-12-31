// Real repositories and processes: what a lead close may delete, and when it may delete it.
import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import { LEAD_CHECKOUT_PROGRAM } from './lead-checkout-program.js';

const baseEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
};

function checkout(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'lead-checkout-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  mkdirSync(repo);
  const env = { ...baseEnv, TMPDIR: root };
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: 'pipe' }).trim();
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), text);
  };
  const argv = (op: string, input: object) => [
    '-e',
    LEAD_CHECKOUT_PROGRAM,
    JSON.stringify({ timeoutMs: 120_000, ...input, op }),
  ];
  const call = (op: string, input: object) => {
    const result = spawnSync(process.execPath, argv(op, input), {
      cwd: repo,
      env,
      encoding: 'utf8',
    });
    return result.status === 0
      ? { ok: true as const, value: JSON.parse(result.stdout) }
      : { ok: false as const, error: result.stderr };
  };
  const must = (op: string, input: object) => {
    const result = call(op, input);
    assert(result.ok, result.ok ? '' : result.error);
    return result.value;
  };
  git('init', '-q', '-b', 'main');
  write('app.txt', 'hello\n');
  write('.gitignore', 'node_modules/\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const read = (target?: string) => must('read', { settles: true, target });
  const settleInput = (seen: ReturnType<typeof read>, leave?: object) => ({
    token: 'close-1',
    expect: { headSha: seen.headSha, workTree: seen.workTree, indexTree: seen.indexTree },
    headTree: seen.headTree,
    dropFiles: true,
    ...(leave ? { leave: { targetSha: seen.targetSha, ...leave } } : {}),
  });
  const has = (file: string) => existsSync(path.join(repo, file));
  return { repo, env, git, write, argv, call, must, read, settleInput, has };
}

test('a file whose new ignore rule goes with the close is recorded before it is dropped', (t) => {
  const { git, write, read, must, settleInput, has } = checkout(t);
  write('node_modules/dep/index.js', 'installed\n');
  write('.gitignore', 'node_modules/\nnotes.txt\nout/*\n');
  write('notes.txt', 'the only copy\n');
  write('out/deep/result.txt', 'result\n');
  write('.husky/_/.gitignore', '*\n');
  write('.husky/_/h', 'hook\n');
  const seen = read();
  assert.deepEqual(seen.hidden, ['notes.txt', 'out/deep/result.txt']);
  assert.match(git('diff', 'HEAD', seen.workTree), /\+the only copy/);
  must('settle', settleInput(seen));
  assert.equal(git('status', '--porcelain'), '');
  assert(!has('notes.txt') && !has('out'));
  assert(has('node_modules/dep/index.js') && has('.husky/_/h'), 'still ignored, so still there');
});

test('a committed ignore rule counts only when the close leaves its branch', (t) => {
  const { git, write, read, must, settleInput, has } = checkout(t);
  git('checkout', '-q', '-b', 'feat');
  write('.gitignore', 'node_modules/\nnotes.txt\n');
  git('commit', '-qam', 'ignore');
  write('notes.txt', 'the only copy\n');
  assert.deepEqual(read().hidden, []);
  const seen = read('main');
  assert.deepEqual(seen.hidden, ['notes.txt']);
  must('settle', settleInput(seen, {}));
  assert(!has('notes.txt'));
  assert.equal(git('rev-parse', 'HEAD'), git('rev-parse', 'main'));
});

test('an ignored file that a commit still tracks is recorded, not overwritten', (t) => {
  const { git, write, read } = checkout(t);
  git('rm', '-q', '--cached', 'app.txt');
  write('.gitignore', 'node_modules/\napp.txt\n');
  write('app.txt', 'edited since\n');
  const seen = read();
  assert.deepEqual(seen.hidden, ['app.txt']);
  assert.match(git('diff', 'HEAD', seen.workTree), /\+edited since/);
});

test('a path that only this clone ignores is recorded when the commit tracks it', (t) => {
  const { git, write, read } = checkout(t);
  git('rm', '-q', '--cached', 'app.txt');
  write('.git/info/exclude', 'app.txt\n');
  assert.deepEqual(read().hidden, ['app.txt']);
});

test('too many files to save is a refusal that names the way out', (t) => {
  const { write, call } = checkout(t);
  write('.gitignore', '');
  for (let n = 0; n < 1001; n++) write(`node_modules/${n}.js`, '');
  write('.gitignore', 'node_modules/\ncache/\n');
  for (let n = 0; n < 1001; n++) write(`cache/${n}`, '');
  const refused = call('read', { settles: true });
  assert(!refused.ok);
  assert.match(refused.error, /1001 ignored files, such as cache\/0, would no longer be ignored/);
  assert(call('read', { settles: false }).ok, 'a review leaves the checkout as it is');
});

test('a file written after the read stops the cleanup before it deletes anything', (t) => {
  const { write, read, call, settleInput, has } = checkout(t);
  write('loose.txt', 'seen\n');
  const seen = read();
  write('newer.txt', 'not seen\n');
  const refused = call('settle', settleInput(seen));
  assert(!refused.ok);
  assert.match(refused.error, /changed since it was read/);
  assert(has('loose.txt') && has('newer.txt'));
});

test('a kept branch that moved on is refused and keeps its newer commit', (t) => {
  const { git, write, read, call, must, settleInput, has } = checkout(t);
  git('checkout', '-q', '-b', 'feat');
  write('app.txt', 'recorded\n');
  git('commit', '-qam', 'recorded');
  const recorded = git('rev-parse', 'HEAD');
  git('checkout', '-q', '--detach');
  write('loose.txt', 'loose\n');
  const newer = git('commit-tree', '-p', recorded, '-m', 'newer', 'HEAD^{tree}');
  git('branch', '-f', 'feat', newer);
  const seen = read('main');
  const refused = call('settle', settleInput(seen, { keepAs: 'feat' }));
  assert(!refused.ok);
  assert.match(refused.error, /Branch feat is at \w{40}, but this close recorded/);
  assert.equal(git('rev-parse', 'feat'), newer);
  assert(has('loose.txt'), 'nothing was changed');

  git('branch', '-m', 'feat', 'feat-newer');
  must('settle', { ...settleInput(seen, { keepAs: 'feat' }), token: 'close-2' });
  assert.equal(git('rev-parse', 'feat'), recorded);
  assert.equal(git('rev-parse', 'feat-newer'), newer);
});

async function until(ready: () => boolean) {
  for (const end = Date.now() + 10_000; !ready(); ) {
    assert(Date.now() < end, 'timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('a cleanup is running until its processes are gone, however they went', async (t) => {
  const { repo, env, git, write, argv, must, read, settleInput, has } = checkout(t);
  const reached = path.join(repo, '.git', 'reached');
  // Restoring app.txt waits, as a large checkout would.
  git('config', 'filter.slow.smudge', `touch '${reached}'; sleep 30; cat`);
  git('config', 'filter.slow.clean', 'cat');
  write('.git/info/attributes', 'app.txt filter=slow\n');
  write('app.txt', 'edited\n');
  const input = settleInput(read());
  const start = (): ChildProcess =>
    spawn(process.execPath, argv('settle', input), { cwd: repo, env, detached: true });
  const cleanup = start();
  const group = -cleanup.pid!;
  let ended = false;
  t.after(() => ended || process.kill(group, 'SIGKILL'));
  await until(() => existsSync(reached));
  assert.deepEqual(must('probe', input), { running: true, pid: cleanup.pid });

  // Git goes on changing files after the process that started it is gone.
  const exited = once(cleanup, 'exit');
  process.kill(cleanup.pid!, 'SIGKILL');
  await exited;
  assert.equal(must('probe', input).running, true);
  process.kill(group, 'SIGKILL');
  ended = true;
  await until(() => !must('probe', input).running);

  // The killed Git left its index lock. The next cleanup removes it once it is old.
  const lock = path.join(repo, '.git', 'index.lock');
  assert(existsSync(lock));
  utimesSync(lock, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  git('config', 'filter.slow.smudge', 'cat');
  must('settle', { ...settleInput(read()), token: 'close-2' });
  assert(!has('.git/index.lock'));
  assert.equal(readFileSync(path.join(repo, 'app.txt'), 'utf8'), 'hello\n');
});

test('a PID that another process got after a reboot does not count as the cleanup', (t) => {
  const { write, must } = checkout(t);
  const group = Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(process.pid)]));
  const lock = (startedAt: number) =>
    write(
      '.git/farmslot-close-close-1.json',
      JSON.stringify({ pid: process.pid, group, startedAt }),
    );
  lock(Date.now() - 24 * 60 * 60_000);
  assert.deepEqual(must('probe', { token: 'close-1' }), { running: false, pid: process.pid });
  lock(Math.round(Date.now() - process.uptime() * 1000));
  assert.equal(must('probe', { token: 'close-1' }).running, true, 'the same process does');
});

test('a cleanup that had not started when it was given up can never start', (t) => {
  const { repo, write, read, call, must, settleInput } = checkout(t);
  write('loose.txt', 'loose\n');
  const input = settleInput(read());
  assert.deepEqual(must('probe', input), { running: false });
  const late = call('settle', input);
  assert(!late.ok);
  assert.match(late.error, /given up before its cleanup started/);
  assert.equal(readFileSync(path.join(repo, 'loose.txt'), 'utf8'), 'loose\n');
});
