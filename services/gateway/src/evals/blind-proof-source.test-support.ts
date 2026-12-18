import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';

import { type BlindGitSpec, buildBlindGitCommand } from './blind-git.js';

export const blindProofGitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_PARAMETERS: '',
  GIT_CONFIG_COUNT: '0',
};

export const BLIND_PROOF_IGNORE = 'dist/\n';

export function blindGit(
  action: 'isolate' | 'boundary' | 'verify' | 'restore',
  spec: BlindGitSpec,
) {
  return spawnSync('bash', ['-c', buildBlindGitCommand(action, spec)], {
    env: blindProofGitEnv,
    encoding: 'utf8',
    timeout: 15_000,
  });
}

export function succeeds<T extends { status: number | null; stderr: string }>(result: T): T {
  assert.equal(result.status, 0, result.stderr);
  return result;
}

export function isolateProofFixture(spec: BlindGitSpec, cleanups: (() => void)[]) {
  succeeds(blindGit('isolate', spec));
  cleanups.push(() =>
    assert.equal(JSON.parse(succeeds(blindGit('restore', spec)).stdout).status, 'restored'),
  );
}

export function prepareProofFixture(
  spec: BlindGitSpec,
  cleanups: (() => void)[],
  task: string,
  runtime: string,
) {
  isolateProofFixture(spec, cleanups);
  succeeds(blindGit('boundary', spec));
  spec.proofBoundary = {
    taskRoot: path.dirname(path.dirname(task)),
    currentTask: task,
    runtimeRoots: [runtime],
    deniedRoots: [],
  };
  succeeds(blindGit('boundary', spec));
}

export function proofFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'blind-proof-source-')));
  const cleanups: (() => void)[] = [];
  t.after(() => {
    for (const cleanup of cleanups.reverse()) cleanup();
    rmSync(root, { recursive: true, force: true });
  });
  const repo = path.join(root, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], {
      env: blindProofGitEnv,
      encoding: 'utf8',
    }).trim();
  git('init', '-q', '-b', 'main');
  for (const [key, value] of [
    ['user.name', 'Fixture'],
    ['user.email', 'fixture@example.invalid'],
    ['commit.gpgsign', 'false'],
  ])
    git('config', key, value);
  writeFileSync(
    path.join(repo, '.gitignore'),
    'tasks/\n.runtime/\ntemp/\n.agent/\nartifacts/\nnode_modules/\n.yarn/\n.metamask/\n',
  );
  writeFileSync(path.join(repo, '.prettierignore'), BLIND_PROOF_IGNORE);
  writeFileSync(path.join(repo, 'value.txt'), 'before\n');
  git('add', '.');
  git('commit', '-qm', 'before');
  const baseSha = git('rev-parse', 'HEAD');
  writeFileSync(path.join(repo, 'value.txt'), 'supplied\n');
  git('commit', '-qam', 'implementation');
  const headSha = git('rev-parse', 'HEAD');
  const spec: BlindGitSpec = {
    slotId: 'proof-slot',
    slotEpoch: 1,
    repo,
    capsule: path.join(root, '.farmslot-blind-evals/proof-slot/trial-1'),
    runId: 'trial',
    branch: 'eval/proof',
    baseSha: headSha,
    referenceCommits: [],
    proof: {
      baseSha,
      headSha,
      treeSha: git('rev-parse', 'HEAD^{tree}'),
      diffSha256: 'a'.repeat(64),
    },
    keepIgnored: ['tasks/qa/current', '.runtime'],
  };
  return { root, repo, git, spec, baseSha, headSha, cleanups };
}
