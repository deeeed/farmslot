import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { type BlindGitSpec, buildBlindGitCommand } from './blind-git.js';

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_PARAMETERS: '',
  GIT_CONFIG_COUNT: '0',
};
const WAITING = 'Waiting for blind trial repository index.lock:';

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'blind-index-lock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(path.join(repo, 'value.txt'), 'base\n');
  writeFileSync(path.join(repo, '.gitignore'), 'cache/\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const spec: BlindGitSpec = {
    slotId: 'fixture-slot',
    slotEpoch: 1,
    repo,
    capsule: path.join(root, 'capsule'),
    runId: 'fixture-trial',
    branch: 'eval/fixture',
    baseSha: git('rev-parse', 'HEAD'),
    referenceCommits: [],
  };
  return { repo, spec, git, lock: path.join(repo, '.git', 'index.lock') };
}

/** A real Git index writer: it holds index.lock until its stdin closes. */
async function holdIndexLock(t: TestContext, repo: string, lock: string) {
  const holder = spawn('git', ['-C', repo, 'update-index', '--index-info'], { env });
  const closed = once(holder, 'close');
  t.after(async () => {
    if (!holder.stdin.writableEnded) holder.stdin.end();
    await closed;
  });
  while (!existsSync(lock)) {
    assert.equal(holder.exitCode, null, 'Git index writer exited before taking its lock');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return { holder, closed };
}

async function isolate(spec: BlindGitSpec, waitSecs: string, onWait?: () => void) {
  const child = spawn('bash', ['-c', buildBlindGitCommand('isolate', spec)], {
    env: { ...env, FARMSLOT_BLIND_GIT_LOCK_WAIT_SECS: waitSecs },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  let waited = false;
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
    if (!waited && stderr.includes(WAITING)) {
      waited = true;
      onWait?.();
    }
  });
  child.stdout.resume();
  const [code] = await once(child, 'close');
  return { code, stderr, waited };
}

test('blind isolate waits for a real Git index writer before moving .git', async (t) => {
  const { repo, spec, lock } = fixture(t);
  const { holder, closed } = await holdIndexLock(t, repo, lock);
  let heldAtWait = false;
  const { code, stderr, waited } = await isolate(spec, '5', () => {
    heldAtWait = existsSync(lock) && holder.exitCode === null;
    holder.stdin.end();
  });
  assert.equal(code, 0, stderr);
  assert.ok(waited, 'isolate entered the index.lock wait');
  assert.ok(heldAtWait, 'the writer still held index.lock when the wait began');
  assert.deepEqual(await closed, [0, null]);
  assert.match(readFileSync(path.join(repo, '.git', 'config'), 'utf8'), /blindRun = fixture-trial/);
  assert.equal(existsSync(path.join(spec.capsule, 'original.entry', 'index.lock')), false);
});

test('blind isolate fails closed when index.lock stays held, leaving .git in place', async (t) => {
  const { repo, spec, lock, git } = fixture(t);
  writeFileSync(lock, '');
  const { code, stderr } = await isolate(spec, '0.25');
  assert.notEqual(code, 0);
  assert.match(
    stderr,
    /Blind trial repository index\.lock remained held before isolation: .*index\.lock/,
  );
  assert.ok(existsSync(lock), 'a held lock is never deleted');
  assert.equal(existsSync(path.join(spec.capsule, 'original.entry')), false);
  assert.doesNotMatch(readFileSync(path.join(repo, '.git', 'config'), 'utf8'), /blindRun/);
  rmSync(lock);
  assert.equal(git('status', '--porcelain'), '');
});

// A failure after the .git swap rolls back while a real Git writer holds the
// restored index.lock. The writer takes the lock once the original .git is back
// and releases it only when the rollback reports its wait.
const CONTENDED_ROLLBACK = `import json, os, runpy, subprocess, sys, time
blind = runpy.run_path(sys.argv[1], run_name='fixture')
g = blind['isolate_locked'].__globals__
spec = json.loads(sys.argv[2])
lock = os.path.join(spec['repo'], '.git', 'index.lock')
holder, observed = [], []
def failing_verify(spec, worker_boundary=True):
    raise RuntimeError('injected failure after the .git swap')
restore_entries = g['restore_submodule_entries']
def contended_restore(state):
    restore_entries(state)
    holder.append(subprocess.Popen(['git', '-C', spec['repo'], 'update-index', '--index-info'],
                                   stdin=subprocess.PIPE))
    while not os.path.exists(lock):
        if holder[0].poll() is not None:
            raise RuntimeError('Git index writer exited before taking its lock')
        time.sleep(0.005)
class Stderr:
    def write(self, text):
        if 'Waiting for blind trial repository index.lock' in text and holder and holder[0].poll() is None:
            observed.append(os.path.exists(lock))
            holder[0].stdin.close()
            holder[0].wait()
        return sys.__stderr__.write(text)
    def flush(self):
        sys.__stderr__.flush()
g['verify'] = failing_verify
g['restore_submodule_entries'] = contended_restore
sys.stderr = Stderr()
try:
    blind['isolate_locked'](spec)
    error = None
except RuntimeError as failure:
    error = str(failure)
finally:
    for process in holder:
        if process.poll() is None:
            process.stdin.close()
            process.wait()
print(json.dumps({'error': error, 'observed': observed, 'holderExit': [p.returncode for p in holder]}))`;

test('blind isolate rollback waits for a real Git index writer before reset', (t) => {
  const { repo, spec, lock, git } = fixture(t);
  mkdirSync(path.join(repo, 'cache'));
  writeFileSync(path.join(repo, 'cache', 'kept.txt'), 'ignored original\n');
  const head = git('rev-parse', 'HEAD');
  const output = execFileSync(
    'python3',
    [
      '-c',
      CONTENDED_ROLLBACK,
      new URL('./blind-git.py', import.meta.url).pathname,
      JSON.stringify(spec),
    ],
    {
      env: { ...env, FARMSLOT_BLIND_GIT_LOCK_WAIT_SECS: '5' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20_000,
    },
  );
  const result = JSON.parse(output.trim().split('\n').at(-1)!) as {
    error: string | null;
    observed: boolean[];
    holderExit: number[];
  };
  assert.equal(result.error, 'injected failure after the .git swap');
  assert.deepEqual(result.observed, [true], 'rollback waited while the writer held index.lock');
  assert.deepEqual(result.holderExit, [0]);
  assert.equal(existsSync(lock), false);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(readFileSync(path.join(repo, 'cache', 'kept.txt'), 'utf8'), 'ignored original\n');
  assert.equal(
    JSON.parse(readFileSync(path.join(spec.capsule, 'state.json'), 'utf8')).phase,
    'restored',
  );
});
