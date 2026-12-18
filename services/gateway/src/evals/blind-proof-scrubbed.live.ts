import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  blindGit,
  blindProofGitEnv as env,
  prepareProofFixture as prepareProof,
  proofFixture,
  succeeds,
} from './blind-proof-source.test-support.js';
import { scrubbedProofSource } from './proof-scrubbed-commits.js';

test('proof input verification allows QA worker TASK.md appends and inputs allowlist while rejecting tampering and symlinks', (t) => {
  const { root, repo, spec, cleanups } = proofFixture(t);
  const task = path.join(repo, 'tasks/qa/current');
  mkdirSync(path.join(task, 'inputs'), { recursive: true });
  mkdirSync(path.join(task, 'assets'), { recursive: true });
  mkdirSync(path.join(repo, '.runtime'));
  const originalTask = '# Prove the supplied change\n';
  writeFileSync(path.join(task, 'TASK.md'), originalTask);
  writeFileSync(path.join(task, 'inputs/qa.json'), '{"profile":"pr"}\n');
  writeFileSync(path.join(task, 'assets/seed.txt'), 'admitted\n');
  prepareProof(spec, cleanups, task, path.join(repo, '.runtime'));

  // Legitimate QA worker outputs: append to TASK.md and create allowlisted inputs/*.
  appendFileSync(path.join(task, 'TASK.md'), '\n## Recipe ACs\n- [x] Verified\n');
  const allowedInputs = [
    'qa-cases.md',
    'qa-scope-request.json',
    'qa-scope-request-local.json',
    'qa-scope-request.local-range.json',
    'qa-scope-range-request.json',
    'qa-index.json',
    'smoke-index.json',
  ];
  for (const name of allowedInputs) {
    writeFileSync(path.join(task, 'inputs', name), name.endsWith('.json') ? '{}\n' : '# Cases\n');
  }
  succeeds(blindGit('verify', spec));
  // Retained dispatch re-running boundary also accepts legitimate worker outputs.
  succeeds(blindGit('boundary', spec));

  // Mutating admitted TASK.md prefix fails; restoring passes.
  writeFileSync(path.join(task, 'TASK.md'), '# Tampered prefix\n\n## Recipe ACs\n');
  let refused = blindGit('verify', spec);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Proof input bytes changed/);
  writeFileSync(path.join(task, 'TASK.md'), originalTask + '\n## Recipe ACs\n- [x] Verified\n');
  succeeds(blindGit('verify', spec));

  // Mutating admitted inputs/qa.json fails; restoring passes.
  writeFileSync(path.join(task, 'inputs/qa.json'), '{"profile":"tampered"}\n');
  refused = blindGit('verify', spec);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Proof input bytes changed/);
  writeFileSync(path.join(task, 'inputs/qa.json'), '{"profile":"pr"}\n');
  succeeds(blindGit('verify', spec));

  // Disallowed filenames, reserved names, subdirectories, and assets additions all fail.
  for (const [rel, content] of [
    ['inputs/evil.txt', 'bad\n'],
    ['inputs/plan.md', 'reserved\n'],
    ['inputs/sub/qa-cases.md', 'nested\n'],
    ['assets/extra.txt', 'extra\n'],
  ] as const) {
    const target = path.join(task, rel);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
    refused = blindGit('verify', spec);
    assert.equal(refused.status, 1, rel);
    assert.match(refused.stderr, /Proof input bytes changed/);
    rmSync(rel.includes('/sub/') ? path.join(task, 'inputs/sub') : target, {
      recursive: true,
      force: true,
    });
    succeeds(blindGit('verify', spec));
  }

  // Symlinks anywhere under pinned roots fail with explicit symlink error.
  const external = path.join(root, 'external.json');
  writeFileSync(external, '{}\n');
  const link = path.join(task, 'inputs/qa-link.json');
  symlinkSync(external, link);
  refused = blindGit('verify', spec);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Proof input symbolic links are forbidden/);
  rmSync(link);
  succeeds(blindGit('verify', spec));

  // Pre-existing empty subdirectory under inputs/ is admitted; deleting empty assets/ fails.
  const emptyAssetsFixture = proofFixture(t);
  const emptyTask = path.join(emptyAssetsFixture.repo, 'tasks/qa/current');
  mkdirSync(path.join(emptyTask, 'inputs/empty-admitted'), { recursive: true });
  mkdirSync(path.join(emptyTask, 'assets'), { recursive: true });
  mkdirSync(path.join(emptyAssetsFixture.repo, '.runtime'));
  writeFileSync(path.join(emptyTask, 'TASK.md'), '# Empty dirs\n');
  writeFileSync(path.join(emptyTask, 'inputs/qa.json'), '{}\n');
  prepareProof(
    emptyAssetsFixture.spec,
    emptyAssetsFixture.cleanups,
    emptyTask,
    path.join(emptyAssetsFixture.repo, '.runtime'),
  );
  succeeds(blindGit('verify', emptyAssetsFixture.spec));
  rmSync(path.join(emptyTask, 'assets'), { recursive: true });
  assert.equal(blindGit('verify', emptyAssetsFixture.spec).status, 1);
  mkdirSync(path.join(emptyTask, 'assets'));
  succeeds(blindGit('verify', emptyAssetsFixture.spec));

  // Pre-existing proof-inputs.json without taskMd/inputsDir stays backward compatible (exact match).
  const receiptPath = path.join(spec.capsule, 'proof-inputs.json');
  const legacyReceipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  delete legacyReceipt.taskMd;
  delete legacyReceipt.inputsDir;
  writeFileSync(receiptPath, JSON.stringify(legacyReceipt) + '\n');
  refused = blindGit('verify', spec);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Proof input bytes changed/);
});

test('proof TASK.md prefix guard requires a newline separator when admitted TASK.md lacked trailing newline', (t) => {
  const { repo, spec, cleanups } = proofFixture(t);
  const task = path.join(repo, 'tasks/qa/current');
  mkdirSync(path.join(task, 'inputs'), { recursive: true });
  mkdirSync(path.join(repo, '.runtime'));
  const noTrailingNewline = '# Prove the supplied change';
  writeFileSync(path.join(task, 'TASK.md'), noTrailingNewline);
  writeFileSync(path.join(task, 'inputs/qa.json'), '{}\n');
  prepareProof(spec, cleanups, task, path.join(repo, '.runtime'));

  writeFileSync(path.join(task, 'TASK.md'), noTrailingNewline + ' inline-tamper\n');
  const refused = blindGit('verify', spec);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Proof input bytes changed/);

  writeFileSync(path.join(task, 'TASK.md'), noTrailingNewline + '\n## Recipe ACs\n');
  succeeds(blindGit('verify', spec));
});

test('scrubbed proof commits hide original PR commit messages and keep restore clean', (t) => {
  const { repo, git, spec, baseSha, cleanups } = proofFixture(t);
  // Replace head with a commit whose message leaks a PR number and an author validation recipe.
  git('reset', '--hard', baseSha);
  writeFileSync(path.join(repo, 'value.txt'), 'scrubbed-supplied\n');
  const secretRecipe = 'SECRET_AUTHOR_VALIDATION_RECIPE_42344';
  git(
    'commit',
    '-qam',
    `fix(perps): settle position (#42344)\n\nValidation recipe: ${secretRecipe}`,
  );
  const realHeadSha = git('rev-parse', 'HEAD');
  const baseTreeSha = git('rev-parse', `${baseSha}^{tree}`);
  const headTreeSha = git('rev-parse', `${realHeadSha}^{tree}`);
  const realDiff = git('diff', `${baseSha}..${realHeadSha}`);
  const diffSha256 = createHash('sha256').update(realDiff).digest('hex');

  const scrubbed = scrubbedProofSource(
    {
      baseSha,
      headSha: realHeadSha,
      treeSha: headTreeSha,
      diffSha256,
    },
    baseTreeSha,
  );
  spec.baseSha = scrubbed.scrubbedHeadSha!;
  spec.proof = scrubbed;
  spec.referenceCommits = [realHeadSha];

  const task = path.join(repo, 'tasks/qa/current');
  mkdirSync(path.join(task, 'inputs'), { recursive: true });
  mkdirSync(path.join(repo, '.runtime'));
  writeFileSync(path.join(task, 'TASK.md'), '# Prove supplied change\n');
  writeFileSync(path.join(task, 'inputs/qa.json'), '{}\n');

  // Non-UTF-8 repo commitEncoding must not alter synthetic commit SHAs.
  git('config', 'i18n.commitEncoding', 'ISO-8859-1');
  // Isolate and verify manually so we can inspect both isolated and restored states.
  succeeds(blindGit('isolate', spec));
  let restored = false;
  cleanups.push(() => {
    if (!restored) succeeds(blindGit('restore', spec));
  });
  succeeds(blindGit('boundary', spec));
  spec.proofBoundary = {
    taskRoot: path.dirname(path.dirname(task)),
    currentTask: task,
    runtimeRoots: [path.join(repo, '.runtime')],
    deniedRoots: [],
  };
  succeeds(blindGit('boundary', spec));

  // Inside the isolated capsule: zero secret text, zero PR number, zero original commit objects.
  const logAll = git('log', '--all', '--format=%H %an <%ae> %at %s %b');
  assert.doesNotMatch(logAll, /#42344/);
  assert.doesNotMatch(logAll, new RegExp(secretRecipe));
  assert.match(logAll, /Farmslot Blind Eval <blind@farmslot\.invalid> 946684800/);
  assert.match(logAll, /Blind proof implementation snapshot/);

  const baseCommitInfo = git(
    'show',
    '--no-patch',
    '--format=%H %an <%ae> %at %s %b',
    scrubbed.scrubbedBaseSha!,
  );
  assert.doesNotMatch(baseCommitInfo, /#42344/);
  assert.doesNotMatch(baseCommitInfo, new RegExp(secretRecipe));
  assert.match(baseCommitInfo, /Farmslot Blind Eval <blind@farmslot\.invalid> 946684800/);
  assert.match(baseCommitInfo, /Blind proof base snapshot/);

  const shown = git('show', 'HEAD');
  assert.doesNotMatch(shown, /#42344/);
  assert.doesNotMatch(shown, new RegExp(secretRecipe));

  assert.notEqual(spawnSync('git', ['-C', repo, 'cat-file', '-e', realHeadSha], { env }).status, 0);
  assert.notEqual(spawnSync('git', ['-C', repo, 'cat-file', '-e', baseSha], { env }).status, 0);
  assert.equal(git('rev-parse', 'HEAD'), scrubbed.scrubbedHeadSha);
  assert.equal(git('rev-parse', 'HEAD^{tree}'), headTreeSha);
  assert.equal(git('rev-parse', `${scrubbed.scrubbedBaseSha}^{tree}`), baseTreeSha);

  const capsuleDiff = git('diff', `${scrubbed.scrubbedBaseSha}..${scrubbed.scrubbedHeadSha}`);
  assert.equal(createHash('sha256').update(capsuleDiff).digest('hex'), diffSha256);
  succeeds(blindGit('verify', spec));

  // Restore leaves the original repo clean with zero synthetic commits or trial branches.
  const restoreReceipt = JSON.parse(succeeds(blindGit('restore', spec)).stdout);
  restored = true;
  assert.equal(restoreReceipt.status, 'restored');
  assert.equal(git('rev-parse', 'HEAD'), realHeadSha);
  assert.equal(git('status', '--porcelain'), '');
  assert.notEqual(
    spawnSync('git', ['-C', repo, 'cat-file', '-e', scrubbed.scrubbedHeadSha!], { env }).status,
    0,
  );
  assert.notEqual(
    spawnSync('git', ['-C', repo, 'cat-file', '-e', scrubbed.scrubbedBaseSha!], { env }).status,
    0,
  );
  assert.notEqual(
    spawnSync('git', ['-C', repo, 'show-ref', '--verify', `refs/heads/${spec.branch}`], { env })
      .status,
    0,
  );
});

test('scrubbed restore preserves dirty tracked edits in capsule and returns ignored files tracked at proof head', (t) => {
  const { repo, git, spec, baseSha, cleanups } = proofFixture(t);
  // Create a proof head that tracks a file ignored at originalHead (baseSha), and deletes a file tracked at originalHead.
  git('reset', '--hard', baseSha);
  writeFileSync(path.join(repo, '.gitignore'), 'tasks/\n.runtime/\nlocal-note.txt\n');
  writeFileSync(path.join(repo, 'orig-only.txt'), 'original-tracked\n');
  git('add', '.');
  git('commit', '-qm', 'ignore local-note and add orig-only on original head');
  const origBase = git('rev-parse', 'HEAD');
  rmSync(path.join(repo, 'orig-only.txt'));
  writeFileSync(
    path.join(repo, '.gitignore'),
    'tasks/\n.runtime/\nlocal-note.txt\norig-only.txt\n',
  );
  writeFileSync(path.join(repo, 'local-note.txt'), 'tracked-by-proof-head\n');
  git('add', '-A');
  git('add', '-f', 'local-note.txt');
  git('commit', '-qm', 'proof head tracks local-note and ignores orig-only');
  const realHead = git('rev-parse', 'HEAD');
  const baseTreeSha = git('rev-parse', `${origBase}^{tree}`);
  const headTreeSha = git('rev-parse', `${realHead}^{tree}`);
  const realDiff = git('diff', `${origBase}..${realHead}`);
  const diffSha256 = createHash('sha256').update(realDiff).digest('hex');

  // Sit at originalHead with a local ignored local-note.txt and a sentinel ORIG_HEAD before isolating.
  git('checkout', '-q', origBase);
  const sentinelOrigHead = baseSha;
  writeFileSync(path.join(repo, '.git/ORIG_HEAD'), sentinelOrigHead + '\n');
  writeFileSync(path.join(repo, 'local-note.txt'), 'operator-local-ignored-bytes\n');

  const scrubbed = scrubbedProofSource(
    { baseSha: origBase, headSha: realHead, treeSha: headTreeSha, diffSha256 },
    baseTreeSha,
  );
  spec.baseSha = scrubbed.scrubbedHeadSha!;
  spec.proof = scrubbed;
  spec.referenceCommits = [realHead];

  succeeds(blindGit('isolate', spec));
  let restored = false;
  cleanups.push(() => {
    if (!restored) succeeds(blindGit('restore', spec));
  });
  // Simulate an unexpected worker tracked edit, a colliding ignored file at orig-only.txt,
  // a staged deletion replaced by a directory, AND an indexed file replaced unstaged by a directory.
  writeFileSync(path.join(repo, 'value.txt'), 'unexpected-worker-edit\n');
  writeFileSync(path.join(repo, 'orig-only.txt'), 'worker-untracked-collision\n');
  git('add', '-f', 'orig-only.txt');
  rmSync(path.join(repo, 'orig-only.txt'));
  mkdirSync(path.join(repo, 'orig-only.txt'));
  writeFileSync(path.join(repo, 'orig-only.txt/unstaged.txt'), 'indexed-file-replaced-by-dir\n');
  git('rm', '-q', '.prettierignore');
  mkdirSync(path.join(repo, '.prettierignore'));
  writeFileSync(path.join(repo, '.prettierignore/nested.txt'), 'staged-delete-dir-file\n');
  const receipt = JSON.parse(succeeds(blindGit('restore', spec)).stdout);
  restored = true;
  assert.equal(receipt.status, 'restored');
  assert.equal(git('rev-parse', 'HEAD'), origBase);
  assert.equal(readFileSync(path.join(repo, '.git/ORIG_HEAD'), 'utf8').trim(), sentinelOrigHead);
  assert.equal(readFileSync(path.join(repo, 'value.txt'), 'utf8'), 'before\n');
  assert.equal(readFileSync(path.join(repo, 'orig-only.txt'), 'utf8'), 'original-tracked\n');
  assert.equal(readFileSync(path.join(repo, '.prettierignore'), 'utf8'), 'dist/\n');
  assert.equal(
    readFileSync(path.join(repo, 'local-note.txt'), 'utf8'),
    'operator-local-ignored-bytes\n',
  );
  assert.equal(
    readFileSync(path.join(spec.capsule, 'proof-dirty-work/files/value.txt'), 'utf8'),
    'unexpected-worker-edit\n',
  );
  assert.equal(
    readFileSync(
      path.join(spec.capsule, 'proof-dirty-work/untracked/orig-only.txt/unstaged.txt'),
      'utf8',
    ),
    'indexed-file-replaced-by-dir\n',
  );
  assert.equal(
    readFileSync(
      path.join(spec.capsule, 'proof-dirty-work/untracked/.prettierignore/nested.txt'),
      'utf8',
    ),
    'staged-delete-dir-file\n',
  );
  assert.equal(existsSync(path.join(spec.capsule, 'candidate.git')), true);
  assert.notEqual(
    spawnSync('git', ['-C', repo, 'cat-file', '-e', scrubbed.scrubbedHeadSha!], { env }).status,
    0,
  );
});

test('scrubbed restore protects assume-unchanged directory collisions and rejects symlinked backup parents on retry', (t) => {
  const { root, repo, git, spec, baseSha, cleanups } = proofFixture(t);
  git('reset', '--hard', baseSha);
  mkdirSync(path.join(repo, 'nested'), { recursive: true });
  writeFileSync(path.join(repo, 'nested/edit.txt'), 'nested-before\n');
  git('add', '.');
  git('commit', '-qm', 'add nested file');
  const origBase = git('rev-parse', 'HEAD');
  writeFileSync(path.join(repo, 'nested/edit.txt'), 'nested-proof\n');
  git('add', '.');
  git('commit', '-qm', 'proof edit nested');
  const realHead = git('rev-parse', 'HEAD');
  const baseTreeSha = git('rev-parse', `${origBase}^{tree}`);
  const headTreeSha = git('rev-parse', `${realHead}^{tree}`);
  const diffSha256 = createHash('sha256')
    .update(git('diff', `${origBase}..${realHead}`))
    .digest('hex');
  git('checkout', '-q', origBase);

  const scrubbed = scrubbedProofSource(
    { baseSha: origBase, headSha: realHead, treeSha: headTreeSha, diffSha256 },
    baseTreeSha,
  );
  spec.baseSha = scrubbed.scrubbedHeadSha!;
  spec.proof = scrubbed;
  spec.referenceCommits = [realHead];

  succeeds(blindGit('isolate', spec));
  let restored = false;
  cleanups.push(() => {
    if (!restored) succeeds(blindGit('restore', spec));
  });

  // 1. Mark a tracked file assume-unchanged, then replace it with a directory holding an untracked file.
  git('update-index', '--assume-unchanged', 'value.txt');
  rmSync(path.join(repo, 'value.txt'));
  mkdirSync(path.join(repo, 'value.txt'));
  writeFileSync(path.join(repo, 'value.txt/kept.txt'), 'assume-unchanged-collision\n');

  // 2. Simulate an interrupted prior restore leaving a symlink at proof-dirty-work/files/nested -> external dir.
  const externalDir = path.join(root, 'external-target');
  mkdirSync(externalDir, { recursive: true });
  writeFileSync(path.join(externalDir, 'edit.txt'), 'external-untouched\n');
  mkdirSync(path.join(spec.capsule, 'proof-dirty-work/files'), { recursive: true });
  symlinkSync(externalDir, path.join(spec.capsule, 'proof-dirty-work/files/nested'));
  writeFileSync(path.join(repo, 'nested/edit.txt'), 'worker-nested-edit\n');

  const receipt = JSON.parse(succeeds(blindGit('restore', spec)).stdout);
  restored = true;
  assert.equal(receipt.status, 'restored');
  assert.equal(readFileSync(path.join(repo, 'value.txt'), 'utf8'), 'before\n');
  assert.equal(
    readFileSync(path.join(spec.capsule, 'proof-dirty-work/untracked/value.txt/kept.txt'), 'utf8'),
    'assume-unchanged-collision\n',
  );
  assert.equal(readFileSync(path.join(externalDir, 'edit.txt'), 'utf8'), 'external-untouched\n');
  assert.equal(
    lstatSync(path.join(spec.capsule, 'proof-dirty-work/files/nested')).isSymbolicLink(),
    true,
  );
  assert.equal(
    readFileSync(path.join(spec.capsule, 'proof-dirty-work/retry-1/files/nested/edit.txt'), 'utf8'),
    'worker-nested-edit\n',
  );
});
