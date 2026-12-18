import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { type BlindGitSpec, buildBlindGitCommand } from './blind-git.js';

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_PARAMETERS: '',
  GIT_CONFIG_COUNT: '0',
};
const START = '# >>> farmslot:do-not-commit >>>';
const END = '# <<< farmslot:do-not-commit <<<';
const IGNORE = 'dist/\n';

function blindGit(action: 'isolate' | 'verify', spec: BlindGitSpec) {
  return spawnSync('bash', ['-c', buildBlindGitCommand(action, spec)], {
    env,
    encoding: 'utf8',
    timeout: 15_000,
  });
}

/** A proof checkout whose original index vouches for injected bytes by stat cache alone. */
function proofFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'blind-proof-source-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  for (const [key, value] of [
    ['user.name', 'Fixture'],
    ['user.email', 'fixture@example.invalid'],
    ['commit.gpgsign', 'false'],
  ])
    git('config', key, value);
  writeFileSync(path.join(repo, '.gitignore'), 'tasks/\n.runtime/\n');
  writeFileSync(path.join(repo, '.prettierignore'), IGNORE);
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
  return { root, repo, git, spec };
}

/** The Extension preflight's clean filter, staged into the index and then lost. */
function hideInjectedBlock(repo: string, git: (...args: string[]) => string) {
  const file = path.join(repo, '.prettierignore');
  writeFileSync(file, `${IGNORE}${START}\ntemp/**\n${END}\n`);
  // Injected long before isolation: an older mtime keeps Git from re-reading a racily clean entry.
  const past = new Date(Date.now() - 60_000);
  utimesSync(file, past, past);
  git('config', 'filter.farmslot-strip.clean', `sed '/${START}/,/${END}/d'`);
  writeFileSync(path.join(repo, '.git/info/attributes'), '.prettierignore filter=farmslot-strip\n');
  // Staging through the filter records the stripped blob with the injected file's stat,
  // as a trial commit does before restore copies its index back into the slot.
  git('add', '.prettierignore');
  assert.equal(git('diff', '--cached', '--name-only'), '');
  git('config', '--remove-section', 'filter.farmslot-strip');
  rmSync(path.join(repo, '.git/info/attributes'));
  assert.equal(git('status', '--porcelain', '--untracked-files=all'), '');
}

test('proof isolation writes committed bytes over entries vouched for only by a stale stat cache', (t) => {
  const { repo, git, spec } = proofFixture(t);
  hideInjectedBlock(repo, git);
  const isolated = blindGit('isolate', spec);
  assert.equal(isolated.status, 0, isolated.stderr);
  assert.equal(JSON.parse(isolated.stdout).status, 'isolated');
  assert.equal(readFileSync(path.join(repo, '.prettierignore'), 'utf8'), IGNORE);
  const journal = JSON.parse(readFileSync(path.join(spec.capsule, 'state.json'), 'utf8'));
  assert.deepEqual(journal.staleStatEntries, ['.prettierignore']);
});

test('proof isolation refuses skip-worktree edits and keeps their bytes', (t) => {
  const { repo, git, spec } = proofFixture(t);
  git('update-index', '--skip-worktree', '.prettierignore');
  writeFileSync(path.join(repo, '.prettierignore'), 'local edit\n');
  const head = git('rev-parse', 'HEAD');
  const refused = blindGit('isolate', spec);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /skip-worktree or assume-unchanged local edits: \.prettierignore/);
  assert.equal(readFileSync(path.join(repo, '.prettierignore'), 'utf8'), 'local edit\n');
  assert.equal(git('rev-parse', 'HEAD'), head);
});

test('proof source verification names the failing predicate with bounded paths', (t) => {
  const { repo, git, spec } = proofFixture(t);
  assert.equal(blindGit('isolate', spec).status, 0);
  writeFileSync(path.join(repo, 'value.txt'), 'tampered\n');
  assert.match(
    blindGit('verify', spec).stderr,
    /Proof implementation changed: unstaged diff \(1 path: value\.txt\)/,
  );
  writeFileSync(path.join(repo, 'value.txt'), 'supplied\n');
  for (let index = 0; index < 7; index++) writeFileSync(path.join(repo, `new-${index}.txt`), '');
  assert.match(
    blindGit('verify', spec).stderr,
    /changed: untracked files \(7 paths: new-0\.txt, new-1\.txt, new-2\.txt, new-3\.txt, new-4\.txt, \.\.\.\)/,
  );
  for (let index = 0; index < 7; index++) rmSync(path.join(repo, `new-${index}.txt`));
  git('commit', '-q', '--allow-empty', '-m', 'later');
  assert.match(blindGit('verify', spec).stderr, /changed: HEAD is [0-9a-f]{40}, expected /);
});

test('proof Seatbelt profile lets realpath stat task ancestors without listing them', (t) => {
  if (process.platform !== 'darwin') return t.skip('Seatbelt is macOS only');
  const { root, repo, spec } = proofFixture(t);
  const task = path.join(repo, 'tasks/qa/current');
  mkdirSync(path.join(task, 'inputs'), { recursive: true });
  mkdirSync(path.join(repo, '.runtime'));
  assert.equal(blindGit('isolate', spec).status, 0);
  mkdirSync(path.join(repo, 'tasks/prior'));
  writeFileSync(path.join(repo, 'tasks/prior/answer.json'), 'golden');
  spec.proofBoundary = {
    taskRoot: path.join(repo, 'tasks'),
    currentTask: task,
    runtimeRoots: [path.join(repo, '.runtime')],
    deniedRoots: [],
  };
  const generated = spawnSync(
    'python3',
    [
      '-c',
      `
import json, os, pathlib, runpy, sys
from unittest.mock import patch
blind = runpy.run_path(sys.argv[1], run_name='fixture')
spec = json.loads(sys.argv[3])
with patch.dict(os.environ, {'HOME': sys.argv[2]}, clear=True):
    print(blind['sandbox_profile'](spec, pathlib.Path(spec['capsule']), [], []))
`,
      fileURLToPath(new URL('./blind-git.py', import.meta.url)),
      root,
      JSON.stringify(spec),
    ],
    { env, encoding: 'utf8', timeout: 4500 },
  );
  assert.equal(generated.status, 0, generated.stderr);
  for (const ancestor of ['tasks', 'tasks/qa'])
    assert.ok(
      generated.stdout.includes(
        `(allow file-read-metadata (literal ${JSON.stringify(path.join(repo, ancestor))}))`,
      ),
    );
  const sandboxed = (...command: string[]) =>
    spawnSync('/usr/bin/sandbox-exec', ['-p', generated.stdout, ...command], {
      encoding: 'utf8',
      timeout: 4500,
    });
  const resolved = sandboxed(
    process.execPath,
    '-e',
    'const fs = require("node:fs"); const t = process.argv[1]; if (fs.realpathSync(t) !== t || fs.realpathSync.native(t) !== t) process.exit(3);',
    task,
  );
  assert.equal(resolved.status, 0, resolved.stderr);
  for (const denied of [
    ['/bin/ls', path.join(repo, 'tasks')],
    ['/bin/ls', path.join(repo, 'tasks/qa')],
    ['/bin/cat', path.join(repo, 'tasks/prior/answer.json')],
  ]) {
    const probe = sandboxed(...denied);
    assert.notEqual(probe.status, 0, denied.join(' '));
    assert.match(probe.stderr, /Operation not permitted/);
  }
});
