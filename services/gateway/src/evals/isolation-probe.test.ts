import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { EvalBlindTrial } from '@farmslot/protocol';

import { makeRun } from '../run-engine/test-fixtures.js';

import { type BlindGitSpec, buildBlindGitCommand } from './blind-git.js';
import {
  ISOLATION_PROBE_FILENAME,
  type IsolationProbe,
  isolationProbeFailures,
  recordBoundaryReceipt,
} from './isolation-probe.js';

const noSlotResources = async () => undefined;
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (repo: string, ...args: string[]) =>
  execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8', stdio: 'pipe' }).trim();
const commit = (repo: string, message: string, ...extra: string[]) => {
  git(
    repo,
    '-c',
    'user.name=F',
    '-c',
    'user.email=f@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    message,
    ...extra,
  );
  return git(repo, 'rev-parse', 'HEAD');
};
const run = (action: 'isolate' | 'probe', spec: BlindGitSpec, runEnv = env) =>
  JSON.parse(
    execFileSync('bash', ['-c', buildBlindGitCommand(action, spec)], {
      env: runEnv,
      encoding: 'utf8',
    }),
  );

test('a merged-PR fix-bug capsule seals history at minute zero; candidate refs fail the probe', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'isolation-probe-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(repo, 'value.txt'), 'old\n');
  git(repo, 'add', '.');
  const baseSha = commit(repo, 'base');
  git(repo, 'checkout', '-qb', 'fix');
  writeFileSync(path.join(repo, 'value.txt'), 'fixed\n');
  git(repo, 'add', '.');
  const fixSha = commit(repo, 'fix');
  git(repo, 'checkout', '-q', 'main');
  const mergeSha =
    (git(
      repo,
      '-c',
      'user.name=F',
      '-c',
      'user.email=f@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'merge',
      '-q',
      '--no-ff',
      '-m',
      'Merge PR',
      'fix',
    ),
    git(repo, 'rev-parse', 'HEAD'));
  git(repo, 'branch', '-qD', 'fix');
  // A readable "origin" that holds the merged answer: a normal slot can fetch it.
  const origin = path.join(root, 'origin.git');
  execFileSync('git', ['clone', '-q', '--bare', repo, origin], { env });
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'checkout', '-q', '--detach', baseSha);
  // Normal slot at the base: the merged answer is one command away.
  assert.equal(git(repo, 'log', '--all', '-1', '--format=%H'), mergeSha);
  git(repo, 'cat-file', '-e', `${mergeSha}^{commit}`);

  const spec: BlindGitSpec = {
    slotId: 'probe-fixture',
    slotEpoch: 1,
    repo,
    capsule: path.join(root, 'capsule'),
    runId: 'probe-run',
    branch: 'fix/eval-probe',
    baseSha,
    referenceCommits: [mergeSha, fixSha],
  };
  assert.equal(run('isolate', spec).status, 'isolated');
  const blind: EvalBlindTrial = {
    version: 1,
    baseSha,
    problemDigest: 'digest',
    referenceCommits: spec.referenceCommits,
    referencePatchId: 'patch',
    forbiddenInputs: [],
  };
  const sealed: IsolationProbe = run('probe', spec);
  assert.equal(sealed.logAllTip, baseSha);
  assert.deepEqual(sealed.reachableCommits, [baseSha]);
  assert.deepEqual(sealed.refsPastBase, []);
  assert.deepEqual(sealed.remoteRefs, [{ name: 'refs/remotes/origin/main', sha: baseSha }]);
  assert(sealed.referenceCommits.every((ref) => !ref.readable));
  assert.equal(sealed.fetch.url, origin);
  assert.notEqual(sealed.fetch.exitCode, 0);
  assert.match(sealed.fetch.stderr, /not allowed/);
  assert.deepEqual(isolationProbeFailures(sealed, blind), []);

  // A token in the parked origin URL never reaches the fetch arguments or the receipt, and a
  // translated Git still reports the refusal the gateway classifies.
  const state = JSON.parse(readFileSync(path.join(spec.capsule, 'state.json'), 'utf8'));
  const parked = state.originalIsDirectory
    ? path.join(spec.capsule, 'original.entry')
    : state.originalDirectory;
  const tokenUrl = 'https://x-access-token:dummy-secret@example.invalid/repo.git';
  execFileSync('git', ['--git-dir', parked, 'remote', 'set-url', 'origin', tokenUrl], { env });
  const bin = path.join(root, 'bin');
  const calls = path.join(root, 'git-calls.log');
  mkdirSync(bin);
  const realGit = execFileSync('bash', ['-c', 'command -v git'], { env, encoding: 'utf8' }).trim();
  writeFileSync(
    path.join(bin, 'git'),
    `#!/bin/bash\nprintf '%s|%s\\n' "$LC_ALL" "$*" >> '${calls}'\nexec '${realGit}' "$@"\n`,
    { mode: 0o755 },
  );
  const french = {
    ...env,
    PATH: `${bin}:${process.env.PATH}`,
    LANG: 'fr_FR.UTF-8',
    LANGUAGE: 'fr',
    LC_ALL: 'fr_FR.UTF-8',
  };
  const tokened: IsolationProbe = run('probe', spec, french);
  const fetches = readFileSync(calls, 'utf8')
    .split('\n')
    .filter((line) => line.includes(' fetch '));
  assert.equal(fetches.length, 1);
  assert.match(fetches[0]!, /^C\|.* fetch --dry-run https:\/\/example\.invalid\/repo\.git /);
  assert.doesNotMatch(fetches[0]!, /dummy-secret/);
  assert.equal(tokened.fetch.url, 'https://example.invalid/repo.git');
  assert.doesNotMatch(JSON.stringify(tokened), /dummy-secret/);
  assert.deepEqual(isolationProbeFailures(tokened, blind), []);

  // The probe must fail on real history past the base, not just pass.
  writeFileSync(path.join(repo, 'value.txt'), 'candidate\n');
  git(repo, 'add', '.');
  const candidate = commit(repo, 'candidate');
  const leaked: IsolationProbe = run('probe', spec);
  const failures = isolationProbeFailures(leaked, blind);
  assert(failures.some((failure) => failure.includes(`git log --all tip is ${candidate}`)));
  assert(failures.some((failure) => failure.includes('refs/heads/fix/eval-probe')));
});

test('a leaking probe is recorded as evidence and refuses the worker start', async (t) => {
  const base = 'a'.repeat(40),
    merge = 'b'.repeat(40);
  const blind: EvalBlindTrial = {
    version: 1,
    baseSha: base,
    problemDigest: 'digest',
    referenceCommits: [merge],
    referencePatchId: 'patch',
    forbiddenInputs: [],
  };
  const root = mkdtempSync(path.join(os.tmpdir(), 'isolation-receipt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = makeRun({
    id: 'receipt-run',
    engineState: {
      evalExperiment: {
        blind,
        experimentId: 'e',
        experimentKey: 'e',
        experimentManifestPath: path.join(root, 'experiment.json'),
        packagePath: path.join(root, 'candidate.json'),
        candidateStrategyFingerprint: 'f'.repeat(64),
        trialId: 'trial',
      },
    },
  });
  const sealed: IsolationProbe = {
    baseSha: base,
    logAllTip: base,
    reachableCommits: [base],
    refsPastBase: [],
    remoteRefs: [{ name: 'refs/remotes/origin/main', sha: base }],
    referenceCommits: [{ sha: merge, readable: false }],
    fetch: {
      url: 'https://user:dummy-secret@example.invalid/repo.git',
      exitCode: 128,
      stderr: "fatal: transport 'https' not allowed",
    },
  };
  const file = path.join(root, ISOLATION_PROBE_FILENAME);
  const ok = await recordBoundaryReceipt(
    run,
    blind,
    { browserCdpPort: 9400, probe: sealed },
    {},
    noSlotResources,
  );
  assert.equal(ok.probe?.path, file);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /dummy-secret/);
  // An inconclusive fetch (timeout, DNS or auth error) does not prove the transport is denied.
  for (const fetch of [
    { exitCode: null, stderr: 'fetch did not finish within 60s' },
    { exitCode: 128, stderr: 'fatal: unable to access: Could not resolve host' },
  ])
    assert.deepEqual(
      isolationProbeFailures({ ...sealed, fetch: { ...sealed.fetch, ...fetch } }, blind),
      [
        `fetching ${sealed.fetch.url} was not refused by the transport policy (exit ${fetch.exitCode ?? 'none'})`,
      ],
    );
  const leaked: IsolationProbe = {
    ...sealed,
    remoteRefs: [{ name: 'refs/remotes/origin/main', sha: merge }],
    referenceCommits: [{ sha: merge, readable: true }],
    fetch: { ...sealed.fetch, exitCode: 0 },
  };
  await assert.rejects(
    recordBoundaryReceipt(run, blind, { browserCdpPort: 9400, probe: leaked }, {}, noSlotResources),
    /minute-zero probe failed, so the worker does not start/,
  );
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).failures, [
    'remote-tracking refs past the base: refs/remotes/origin/main',
    `reference commits are readable: ${merge}`,
    'fetching https://example.invalid/repo.git succeeded',
  ]);
});
