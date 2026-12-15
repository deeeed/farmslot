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
  return { repo, spec, lock: path.join(repo, '.git', 'index.lock') };
}

async function isolate(spec: BlindGitSpec, waitSecs: string, onPrepared?: () => void) {
  const child = spawn('bash', ['-c', buildBlindGitCommand('isolate', spec)], {
    env: { ...env, FARMSLOT_BLIND_GIT_LOCK_WAIT_SECS: waitSecs },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  child.stdout.resume();
  // The prepared index is written just before .git moves: the swap is about to start.
  const prepared = path.join(spec.capsule, 'prepared.git', 'index');
  const poll = setInterval(() => {
    if (onPrepared && existsSync(prepared)) {
      clearInterval(poll);
      onPrepared();
    }
  }, 5);
  const [code] = await once(child, 'exit');
  clearInterval(poll);
  return { code, stderr };
}

test('blind isolate waits for a transient index.lock before moving .git', async (t) => {
  const { repo, spec, lock } = fixture(t);
  writeFileSync(lock, '');
  let released = 0;
  let release: NodeJS.Timeout | undefined;
  t.after(() => clearTimeout(release));
  const { code, stderr } = await isolate(spec, '5', () => {
    release = setTimeout(() => {
      rmSync(lock, { force: true });
      released = Date.now();
    }, 200);
  });
  assert.equal(code, 0, stderr);
  assert.ok(released > 0, 'lock was still held when the swap reached .git');
  assert.match(readFileSync(path.join(repo, '.git', 'config'), 'utf8'), /blindRun = fixture-trial/);
  assert.equal(existsSync(path.join(spec.capsule, 'original.entry', 'index.lock')), false);
});

test('blind isolate fails closed when index.lock stays held, leaving .git in place', async (t) => {
  const { repo, spec, lock } = fixture(t);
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
  assert.equal(
    execFileSync('git', ['-C', repo, 'status', '--porcelain'], { env, encoding: 'utf8' }),
    '',
  );
});
