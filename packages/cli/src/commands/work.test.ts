import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Command } from 'commander';

import type { WorkSnapshot } from '@farmslot/agent-runtime/observable-work';

import { OutputContext } from '../output.js';

import { registerWorkCommand } from './work.js';

const BIN = fileURLToPath(new URL('../../bin/farmslot.mjs', import.meta.url));

interface Envelope {
  status: string;
  exitCode: number;
  data: { snapshot: WorkSnapshot; next: string; units: WorkSnapshot[]; verifiedPass: boolean };
  error: { message: string; userAction: string; details?: { currentSeq?: number } };
}

function setup(t: TestContext) {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'farmslot-work-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const checkout = path.join(home, 'checkout');
  mkdirSync(checkout);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    FARMSLOT_HOME: path.join(home, 'farm'),
    XDG_STATE_HOME: path.join(home, 'state'),
  };
  delete env.OBSERVABLE_WORK_ROOT;
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: checkout, env: { PATH: process.env.PATH, HOME: home } });
  git('init', '-q');
  /** The real CLI as an agent's shell runs it: no terminal, JSON on stdout. */
  const work = (args: string[], { cwd = checkout, input }: { cwd?: string; input?: string } = {}) =>
    new Promise<Envelope & { code: number | null }>((resolve, reject) => {
      const child = spawn(process.execPath, [BIN, 'work', ...args], {
        cwd,
        env,
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout!.on('data', (chunk) => (stdout += String(chunk)));
      child.stderr!.on('data', (chunk) => (stderr += String(chunk)));
      child.on('error', reject);
      child.on('close', (code) => {
        try {
          resolve({ code, ...(JSON.parse(stdout) as Envelope) });
        } catch {
          reject(new Error(`exit ${code}, not one JSON document: ${stdout}\n${stderr}`));
        }
      });
      child.stdin?.end(input);
    });
  return { home, checkout, git, work };
}

/** The same command tree in this process, for the cases that need no real stdin or exit. */
function inProcess(t: TestContext) {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'farmslot-work-')));
  const { OBSERVABLE_WORK_ROOT: inherited } = process.env;
  process.env.OBSERVABLE_WORK_ROOT = path.join(home, 'root');
  t.after(() => {
    if (inherited === undefined) delete process.env.OBSERVABLE_WORK_ROOT;
    else process.env.OBSERVABLE_WORK_ROOT = inherited;
    rmSync(home, { recursive: true, force: true });
  });
  const work = async (args: string[]): Promise<Envelope & { code: number | undefined }> => {
    const program = new Command('farmslot').option('--json').exitOverride();
    registerWorkCommand(program);
    // The test runner reports over stdout, so the document is taken before it is written there.
    let printed: unknown;
    const write = t.mock.method(OutputContext.prototype, 'writeJson', (data: unknown) => {
      printed = data;
    });
    const before = process.exitCode;
    process.exitCode = 0;
    try {
      await program.parseAsync(['node', 'farmslot', 'work', ...args, '--json']);
      return { code: Number(process.exitCode), ...(printed as Envelope) };
    } finally {
      write.mock.restore();
      process.exitCode = before;
    }
  };
  return { home, work };
}

describe('farmslot work', () => {
  it('each printed command moves the unit on, in its own worktree only', async (t) => {
    const { home, checkout, git, work } = setup(t);
    const linked = path.join(home, 'linked');
    const author = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];
    git(...author, '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'first');
    git('worktree', 'add', '-q', linked);
    const created = await work(['init', '--title', 'Fix the redirect', '--total', '1']);
    assert.equal(created.code, 0);
    const { id } = created.data.snapshot;
    assert.equal(created.data.next, `farmslot work step ${id} --if-seq 1 --done 1`);
    const stepped = await work(created.data.next.split(' ').slice(2));
    assert.deepEqual(stepped.data.snapshot.plan, { total: 1, done: 1 });
    const [done, elsewhere] = await Promise.all([
      work(stepped.data.next.split(' ').slice(2)),
      work(['read'], { cwd: linked }),
    ]);
    assert.equal(done.data.snapshot.state, 'done');
    assert.deepEqual(elsewhere.data.units, []);
    assert.deepEqual(readdirSync(checkout), ['.git']);
  });

  it('a question refuses every other write until its owner resolves the reply', async (t) => {
    const { work } = inProcess(t);
    const choices = ['--choice', 'keep=Keep it', '--choice', 'drop=Drop it'];
    const asked = await work(['init', '--title', 'Choose', '--ask', 'Keep it?', ...choices]);
    const { id, state } = asked.data.snapshot;
    assert.equal(state, 'blocked');
    const bypass = await work(['put', id, '--if-seq', '1', '--state', 'done']);
    assert.deepEqual([bypass.code, bypass.exitCode, bypass.error.details?.currentSeq], [3, 3, 1]);
    assert.match(
      bypass.error.userAction,
      new RegExp(`^farmslot work read ${id} \\(it is blocked at seq 1`),
    );
    const replied = await work(['reply', id, 'keep', '--if-seq', '1']);
    assert.equal(replied.data.next, `farmslot work resolve ${id} --if-seq 2 accept running`);
    const misread = await work(['resolve', id, '--if-seq', '2', 'accept', 'cancelled']);
    assert.deepEqual([misread.code, misread.error.userAction], [2, `farmslot work read ${id}`]);
    const resolved = await work(replied.data.next.split(' ').slice(2));
    assert.deepEqual(resolved.data.snapshot.last, { q: 1, accepted: 'keep' });
    const noted = await work(['put', id, '--if-seq', '3', '--note', 'Moving', '--cost', '1.25']);
    assert.deepEqual(noted.data.snapshot.cost, { usd: 1.25, basis: 'estimate' });
    const cleared = await work(['put', id, '--if-seq', '4', '--clear', 'note']);
    assert.equal(cleared.data.snapshot.note, undefined);
  });

  it('JSON on stdin, flags over it, and an explicit root that suggestions repeat', async (t) => {
    const { home, work } = setup(t);
    const root = path.join(home, 'explicit root');
    const input = JSON.stringify({
      title: 'From stdin',
      producer: 'org.example.ci',
      state: 'queued',
    });
    const created = await work(['init', '--stdin', '--title', 'From a flag', '--root', root], {
      input,
    });
    assert.deepEqual(
      [created.data.snapshot.title, created.data.snapshot.producer, created.data.snapshot.state],
      ['From a flag', 'org.example.ci', 'queued'],
    );
    assert.ok(created.data.next.endsWith(`--root '${root}'`));
    const { id } = created.data.snapshot;
    const [put, duplicate] = await Promise.all([
      work(['put', id, '--if-seq', '1', '--root', root], { input: '{"note":"plain"}' }),
      work(['init', '--root', root], { input: '{"title":"a","title":"b"}' }),
    ]);
    assert.equal(put.data.snapshot.note, 'plain');
    assert.match(duplicate.error.message, /duplicate key/);
  });

  it('gives usage errors the same exit code and one envelope through the real entry point', async (t) => {
    const { home, work } = setup(t);
    const [empty, unknown] = await Promise.all([
      work(['init', '--root', home]),
      work(['put', '--unknown']),
    ]);
    assert.deepEqual([empty.code, empty.exitCode, unknown.code, unknown.exitCode], [2, 2, 2, 2]);
    assert.match(empty.error.userAction, /work init --title/);
    assert.match(unknown.error.userAction, /work put <id>/);
  });

  it('every mistake exits 2 with a command that works', async (t) => {
    const { home, work } = inProcess(t);
    const created = await work(['init', '--title', 'Teach']);
    const { id } = created.data.snapshot;
    const cases: [string[], RegExp][] = [
      [['step', id, '--done', '1'], new RegExp(`work step ${id} --if-seq 1`)],
      [['put', '--if-seq', '1', '--note', 'x'], /work put <id>/],
      [['put', id, '--if-seq', '1', '--state', 'paused'], new RegExp(`put ${id} --if-seq 1`)],
      [['resolve', id, '--if-seq', '1', 'accept'], /work read [0-9a-f]{32}$/],
      [['step', id, '--if-seq', '1', '--done', '1'], /--total 3/],
      [['read', '--root', 'relative'], /work read/],
      [['read', '--root', path.join(home, 'absent')], /work read/],
      [['check'], /work check/],
      [['reconcile', '--task-dir', path.join(home, 'absent')], /--task-dir/],
    ];
    for (const [args, action] of cases) {
      const { code, exitCode, error } = await work(args);
      assert.deepEqual([code, exitCode], [2, 2], args.join(' '));
      assert.match(error.userAction, action);
    }
  });

  it('verify keeps the checks apart and reconcile projects a task', async (t) => {
    const { home, work } = inProcess(t);
    const taskDir = path.join(home, 'task');
    mkdirSync(taskDir);
    writeFileSync(path.join(taskDir, 'CHECKLIST.md'), '# Ship it\n\n- [ ] Build\n');
    const waitingForOperator = { who: 'lead', reason: 'Pick one', since: '2026-12-20T10:00:00Z' };
    const signal = { status: 'running', attemptId: 'a', waitingForOperator };
    writeFileSync(path.join(taskDir, 'SIGNAL.json'), JSON.stringify(signal));
    const digest = `sha256:${'a'.repeat(64)}`;
    const format = 'io.farmslot.evidence-review-bundle.v1';
    const projected = await work(['reconcile', '--task-dir', taskDir]);
    const proven = await work([
      'init',
      '--title',
      'Proven',
      '--proof',
      digest,
      '--proof-format',
      format,
    ]);
    assert.deepEqual(
      [projected.data.snapshot.state, projected.data.snapshot.title],
      ['blocked', 'Ship it'],
    );
    const checked = await work(['verify', proven.data.snapshot.id, '--store', home]);
    assert.deepEqual([checked.code, checked.data.verifiedPass], [0, false]);
    const runResult = path.join(home, 'run.json');
    writeFileSync(runResult, '{"runPassed":false,"runPassed":true}');
    const ambiguous = ['--store', home, '--run-result', runResult];
    const refused = await work(['verify', proven.data.snapshot.id, ...ambiguous]);
    assert.match(refused.error.message, /duplicate key "runPassed"/);
    const alias = path.join(home, 'alias.json');
    symlinkSync(runResult, alias);
    const linked = await work(['check', alias]);
    assert.deepEqual([linked.code, /symbolic link/.test(linked.error.message)], [2, true]);
  });
});
