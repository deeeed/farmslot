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

test('an ignored file whose rule goes with the close is named and never saved', (t) => {
  const { repo, git, write, read, call, settleInput } = checkout(t);
  write('node_modules/dep/index.js', 'installed\n');
  write('.gitignore', 'node_modules/\n.env.local\nout/\nlogs/*\n');
  write('.env.local', 'TOKEN=not-for-anyone\n');
  write('out/deep/result.txt', 'result\n');
  write('logs/today', 'log\n');
  write('.husky/_/.gitignore', '*\n');
  write('.husky/_/h', 'hook\n');
  const seen = read();
  assert.deepEqual(seen.hidden, ['.env.local', 'logs/today', 'out/'], 'still ignored: the rest');
  assert.doesNotMatch(git('diff', 'HEAD', seen.workTree), /not-for-anyone/);
  const refused = call('settle', settleInput(seen));
  assert(!refused.ok);
  assert.match(refused.error, /would lose their ignore rule: \.env\.local, logs\/today, out\//);
  assert.equal(readFileSync(path.join(repo, '.env.local'), 'utf8'), 'TOKEN=not-for-anyone\n');
  assert.match(git('diff'), /\+\.env\.local/, 'the rule is still there');
});

test('a directory that stays partly ignored names only the files that would show', (t) => {
  const { write, read } = checkout(t);
  write('.gitignore', 'node_modules/\nout/\n');
  write('out/node_modules/x.js', 'installed\n');
  write('out/report.txt', 'report\n');
  assert.deepEqual(read().hidden, ['out/report.txt']);
});

test('a committed ignore rule counts only when the close leaves its branch', (t) => {
  const { repo, git, write, read, must, settleInput, has } = checkout(t);
  git('checkout', '-q', '-b', 'feat');
  write('.gitignore', 'node_modules/\nnotes.txt\n');
  git('commit', '-qam', 'ignore');
  write('notes.txt', 'mine\n');
  assert.deepEqual(read().hidden, []);
  assert.deepEqual(read('main').hidden, ['notes.txt']);
  rmSync(path.join(repo, 'notes.txt'));
  must('settle', settleInput(read('main'), {}));
  assert(!has('notes.txt'));
  assert.equal(git('rev-parse', 'HEAD'), git('rev-parse', 'main'));
});

test('an ignored file that a commit still tracks is named, not overwritten', (t) => {
  const { git, write, read } = checkout(t);
  git('rm', '-q', '--cached', 'app.txt');
  write('.git/info/exclude', 'app.txt\n');
  assert.deepEqual(read().hidden, ['app.txt']);
});

test('an ignored file standing where a tracked directory goes is named, not deleted', (t) => {
  const { repo, git, write, read, call, settleInput } = checkout(t);
  write('secrets/example.json', '{}\n');
  git('add', '.');
  git('commit', '-qm', 'secrets');
  rmSync(path.join(repo, 'secrets'), { recursive: true });
  write('.git/info/exclude', 'secrets\n');
  write('secrets', 'TOKEN=not-for-anyone\n');
  const seen = read();
  const refused = call('settle', settleInput(seen));
  assert.equal(readFileSync(path.join(repo, 'secrets'), 'utf8'), 'TOKEN=not-for-anyone\n');
  assert.deepEqual(seen.hidden, ['secrets']);
  assert(!refused.ok);
  assert.match(refused.error, /: secrets$/);
});

test('an ignored file in the way is found when only the letter case differs', (t) => {
  const { repo, git, write, read } = checkout(t);
  if (git('config', '--type=bool', '--default=false', 'core.ignoreCase') !== 'true') {
    return t.skip('this disk tells letter case apart');
  }
  // Git itself folds the case of ASCII letters only.
  for (const folder of ['secrets', 'donn\u00e9es']) write(`${folder}/example.json`, '{}\n');
  git('add', '.');
  git('commit', '-qm', 'folders');
  for (const folder of ['secrets', 'donn\u00e9es']) {
    rmSync(path.join(repo, folder), { recursive: true });
    write(folder.toUpperCase(), 'TOKEN=not-for-anyone\n');
  }
  write('.git/info/exclude', 'SECRETS\nDONN\u00c9ES\n');
  assert.deepEqual(read().hidden, ['DONN\u00c9ES', 'SECRETS']);
});

test('pathspec settings in the environment do not hide an ignored file', (t) => {
  const { env, git, write, read } = checkout(t);
  write('.gitignore', 'node_modules/\n.env.local\n');
  write('.env.local', 'TOKEN=not-for-anyone\n');
  git('rm', '-q', '--cached', 'app.txt');
  write('.git/info/exclude', 'app.txt\n');
  for (const name of ['GIT_LITERAL_PATHSPECS', 'GIT_ICASE_PATHSPECS']) {
    Object.assign(env, { [name]: '1' });
    assert.deepEqual(read().hidden, ['.env.local', 'app.txt'], name);
    Reflect.deleteProperty(env, name);
  }
});

test('an ignored file is not in the way of a directory that a sparse checkout leaves out', (t) => {
  const { repo, git, write, read, must, settleInput } = checkout(t);
  write('app/main.txt', 'main\n');
  git('add', '.');
  git('commit', '-qm', 'app');
  git('checkout', '-q', '-b', 'feat');
  git('checkout', '-q', 'main');
  write('secrets/example.json', '{}\n');
  git('add', '.');
  git('commit', '-qm', 'secrets');
  git('checkout', '-q', 'feat');
  git('sparse-checkout', 'set', 'app');
  write('.git/info/exclude', 'secrets\n');
  write('secrets', 'TOKEN=not-for-anyone\n');
  const seen = read('main');
  assert.deepEqual(seen.hidden, []);
  must('settle', settleInput(seen, {}));
  assert.equal(git('rev-parse', 'HEAD'), git('rev-parse', 'main'));
  assert.equal(readFileSync(path.join(repo, 'secrets'), 'utf8'), 'TOKEN=not-for-anyone\n');
});

test('more directories that lose their ignore rule take no more Git commands', (t) => {
  const { repo, env, write, read } = checkout(t);
  const trace = path.join(path.dirname(repo), 'trace');
  write('.gitignore', 'node_modules/\nout-*/\n');
  const commandsFor = (count: number) => {
    const reports: string[] = [];
    for (let n = 1; n <= count; n++) {
      write(`out-${n}/node_modules/x.js`, 'installed\n');
      write(`out-${n}/report.txt`, 'report\n');
      reports.push(`out-${n}/report.txt`);
    }
    writeFileSync(trace, '');
    Object.assign(env, { GIT_TRACE: trace });
    assert.deepEqual(read().hidden, reports);
    return readFileSync(trace, 'utf8').match(/trace: built-in: git /g)?.length;
  };
  const one = commandsFor(1);
  assert.equal(commandsFor(8), one);
});

test('an edit in the second the index was written is seen, however late the read', (t) => {
  const { repo, git, write, read } = checkout(t);
  // Leaves Git the time and the size of a file to go by, as when an inode number is reused.
  git('config', 'core.checkStat', 'minimal');
  git('config', 'core.trustctime', 'false');
  const second = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
  const age = (file: string) => utimesSync(path.join(repo, file), second, second);
  age('app.txt');
  git('update-index', '--refresh');
  write('app.txt', 'HELLO\n');
  age('app.txt');
  age('.git/index');
  assert.equal(git('show', `${read().workTree}:app.txt`), 'HELLO');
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

/** A branch that differs from main in a.txt and b.txt, whose close Git was killed in. */
async function killedSwitch(t: TestContext) {
  const lab = checkout(t);
  const { repo, env, git, write, argv, read, settleInput } = lab;
  for (const file of ['a.txt', 'b.txt', 'other.txt']) write(file, 'main\n');
  git('add', '.');
  git('commit', '-qm', 'files');
  git('checkout', '-q', '-b', 'feat');
  for (const file of ['a.txt', 'b.txt']) write(file, 'feat\n');
  git('commit', '-qam', 'feat');
  const recorded = read('main');
  const reached = path.join(repo, '.git', 'reached');
  git('config', 'filter.slow.smudge', `touch '${reached}'; sleep 30; cat`);
  git('config', 'filter.slow.clean', 'cat');
  write('.git/info/attributes', 'b.txt filter=slow\n');
  const cleanup = spawn(process.execPath, argv('settle', settleInput(recorded, {})), {
    cwd: repo,
    env,
    detached: true,
  });
  const exited = once(cleanup, 'exit');
  await until(() => existsSync(reached));
  process.kill(-cleanup.pid!, 'SIGKILL');
  await exited;
  const left = () => {
    const now = read(recorded.targetSha);
    const { headTree, workTree, targetTree } = now;
    return { now, files: lab.must('unrecorded', { recorded, headTree, workTree, targetTree }) };
  };
  return { ...lab, recorded, left };
}

test('files that a killed switch already changed do not stop the retry', async (t) => {
  const { repo, git, must, settleInput, recorded, left, has } = await killedSwitch(t);
  assert.equal(git('rev-parse', 'HEAD'), recorded.headSha, 'still on the branch');
  assert.equal(readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'main\n');
  assert(!has('b.txt'));
  const { now, files } = left();
  assert.deepEqual(files, []);
  git('config', 'filter.slow.smudge', 'cat');
  const old = new Date(Date.now() - 60_000);
  utimesSync(path.join(repo, '.git', 'index.lock'), old, old);
  must('settle', { ...settleInput(now, {}), token: 'close-2' });
  assert.equal(git('rev-parse', 'HEAD'), recorded.targetSha);
  assert.equal(git('status', '--porcelain'), '');
});

test('a tracked file deleted after the interruption is reported, not restored', async (t) => {
  const { repo, write, left } = await killedSwitch(t);
  rmSync(path.join(repo, 'other.txt'));
  assert.deepEqual(left().files, ['b.txt', 'other.txt']);
  write('b.txt', 'main\n');
  assert.deepEqual(left().files, ['other.txt'], 'Git had no reason to write this one');
  rmSync(path.join(repo, 'b.txt'));
  rmSync(path.join(repo, '.git', 'index.lock'));
  assert.deepEqual(left().files, ['b.txt', 'other.txt'], 'no lock: Git was not killed');
});

test('a deletion before the cleanup began is never taken for the work of Git', (t) => {
  const { repo, git, write, read, must } = checkout(t);
  git('checkout', '-q', '-b', 'feat');
  write('app.txt', 'feat\n');
  git('commit', '-qam', 'feat');
  write('loose.txt', 'loose\n');
  const recorded = read('main');
  rmSync(path.join(repo, 'app.txt'));
  const { headTree, workTree, targetTree } = read('main');
  const files = must('unrecorded', { recorded, headTree, workTree, targetTree });
  assert.deepEqual(files, ['app.txt']);
});
