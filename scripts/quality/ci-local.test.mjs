import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildDistAtomic, inputHash, workspacePackages } from '../build-dist-atomic.mjs';

import { runTimedSteps } from './lib/step-timing.mjs';
import { ciParitySteps, localPreflightSteps } from './ci-local.mjs';
import { testFiles } from './full-ci-commands.mjs';
import { workspaceSuiteFiles } from './workspace-test-targets.mjs';

test('local parity scopes formatting without dropping global checks and stops at a failure', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ci-local-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const changed = 'apps/command-center/ui/changed.ts';
  const deleted = 'apps/command-center/ui/deleted.ts';
  mkdirSync(path.dirname(path.join(root, changed)), { recursive: true });
  writeFileSync(path.join(root, changed), 'export {};\n');
  const steps = ciParitySteps([changed, deleted], root);
  assert.ok(steps[0][1].includes(path.join(root, changed)));
  assert.ok(!steps[0][1].includes(path.join(root, deleted)));
  assert.ok(steps.some(([, command]) => command.includes('quality:authorization')));
  assert.ok(steps.some(([, command]) => command.includes('test:project-hooks')));
  assert.ok(steps.some(([, command]) => command.includes('quality:cached-panel-reads')));
  let calls = 0;
  const result = runTimedSteps(steps, {
    prefix: 'proof',
    log: () => {},
    spawn: () => ({ status: ++calls === 2 ? 7 : 0 }),
  });
  assert.equal(calls, 2);
  assert.equal(result.failure.status, 7);
});

test('CI consumes the shared parity steps and has no second list of those guards', () => {
  const workflow = readFileSync(
    new URL('../../.github/workflows/farmslot-quality.yml', import.meta.url),
    'utf8',
  );
  assert.match(workflow, /node scripts\/quality\/pr-ci-plan\.mjs/);
  const planner = readFileSync(new URL('./pr-ci-plan.mjs', import.meta.url), 'utf8');
  assert.match(planner, /const parity = ciParitySteps\(changed, root\)/);
  for (const name of [
    'format:check',
    'quality:authorization',
    'quality:method-matrix',
    'test:project-hooks',
  ]) {
    assert.ok(!workflow.includes(`run: yarn ${name}`), `${name} duplicated in workflow`);
  }
});

test('a mixed PR checks every changed workspace file and honours the repository ignore file', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ci-format-scope-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = fileURLToPath(new URL('../..', import.meta.url));
  writeFileSync(
    path.join(root, '.prettierignore'),
    readFileSync(path.join(repo, '.prettierignore'), 'utf8'),
  );
  const unformatted = 'export const  value={a:1}\n';
  const files = {
    'apps/command-center/ui/changed.ts': 'export {};\n',
    'packages/protocol/src/changed.ts': unformatted,
    'packages/agent-runtime/scripts/changed.mjs': unformatted,
    // Ignored by the repository rules: farm templates and frozen evidence keep their bytes.
    'projects/farm/templates/worker/dev.md': 'fixture',
    'docs/operations/evidence/receipt.json': '{"a":1}',
  };
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
  const changed = [...Object.keys(files), 'packages/protocol/src/deleted.ts'];
  const format = ciParitySteps(changed, root).find(([name]) => name === 'format')[1];
  assert.deepEqual(
    format.slice(format.indexOf('--ignore-path'), format.indexOf('--ignore-path') + 2),
    ['--ignore-path', path.join(root, '.prettierignore')],
  );
  for (const file of Object.keys(files)) assert.ok(format.includes(path.join(root, file)), file);
  assert.ok(!format.includes(path.join(root, 'packages/protocol/src/deleted.ts')));
  const check = (argv) =>
    spawnSync(argv[0], argv.slice(1), { cwd: repo, encoding: 'utf8', timeout: 60_000 });

  const failed = check(format);
  assert.equal(failed.status, 1, failed.stderr);
  const flagged = failed.stderr + failed.stdout;
  assert.match(flagged, /packages\/protocol\/src\/changed\.ts/);
  assert.match(flagged, /packages\/agent-runtime\/scripts\/changed\.mjs/);
  assert.doesNotMatch(flagged, /projects\/farm|docs\/operations\/evidence|apps\/command-center/);

  for (const file of [
    'packages/protocol/src/changed.ts',
    'packages/agent-runtime/scripts/changed.mjs',
  ])
    writeFileSync(path.join(root, file), 'export const value = { a: 1 };\n');
  const passed = check(format);
  assert.equal(passed.status, 0, passed.stderr + passed.stdout);
  assert.deepEqual(ciParitySteps(null, root)[0], ['format', ['yarn', 'format:check']]);
});

test('review and receipt guards run only for their changed scope', () => {
  const names = (files) => ciParitySteps(files, process.cwd()).map(([name]) => name);
  assert.ok(
    names(['services/gateway/src/review/review-agent.ts']).includes(
      'static review execution guard',
    ),
  );
  assert.ok(!names(['docs/readme.md']).includes('static review execution guard'));
  assert.ok(
    names(['packages/agent-runtime/scripts/worker-terminal-contract.cjs']).includes(
      'deterministic receipt guard',
    ),
  );
  assert.ok(!names(['docs/readme.md']).includes('deterministic receipt guard'));
});

test('the receipt guard retains the whole declared regression family after behavior splits', () => {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const dir = 'packages/agent-runtime';
  const pkg = JSON.parse(readFileSync(path.join(root, dir, 'package.json'), 'utf8'));
  const declared = [...workspaceSuiteFiles([{ dir, test: pkg.scripts.test }], root)]
    .filter((file) => file.startsWith(`${dir}/test/deterministic-checks`))
    .sort();
  assert.ok(declared.length > 1, 'the package declares the split regression files');
  for (const changed of [
    `${dir}/scripts/worker-terminal-contract.cjs`,
    `${dir}/test/deterministic-checks.test-support.cjs`,
    `${dir}/test/git-fixtures.cjs`,
    ...declared,
  ]) {
    const guard = ciParitySteps([changed], root).find(
      ([name]) => name === 'deterministic receipt guard',
    );
    assert.ok(guard, changed);
    assert.deepEqual(testFiles({ words: guard[1], cwd: '.', test: true }, root), declared);
  }
});

test('local guards leave integration suites in their owning package jobs', () => {
  const commands = ciParitySteps(null, process.cwd()).flatMap(([, command]) => command);
  assert.ok(commands.includes('src/review/static-review-execution.test.ts'));
  for (const file of [
    'src/review/native-review-settlement.test.ts',
    'src/review/reviewed-inputs.test.ts',
    'src/tasks/deterministic-checks.test.ts',
    'src/tasks/acceptance-terminal-contract.test.ts',
    'src/tasks/writer.test.ts',
  ]) {
    assert.ok(!commands.includes(file), file);
  }
});

test('offline read analysis follows its client, protocol and tooling inputs', () => {
  const selected = (files) =>
    ciParitySteps(files, process.cwd()).some(([name]) => name === 'offline-first reads');
  assert.equal(selected(['services/gateway/src/runners/registry-safe-send.test.ts']), false);
  for (const file of [
    'apps/command-center/ui/src/view.ts',
    'apps/companion/src/view.ts',
    'packages/protocol/src/rpc/pr.ts',
    'packages/review-dispatch/src/native-worker-target.ts',
    'scripts/quality/check-cached-panel-reads.mjs',
    'scripts/quality/offline-reads-baseline.json',
    'yarn.lock',
  ]) {
    assert.equal(selected([file]), true, file);
  }
  assert.equal(selected(null), true);
});

test('ciParitySteps excludes symlinks from explicit prettier arguments', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ci-local-symlink-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'CLAUDE.md'), '# Guide\n');
  symlinkSync('CLAUDE.md', path.join(dir, 'AGENTS.md'));
  const steps = ciParitySteps(['CLAUDE.md', 'AGENTS.md'], dir);
  assert.deepEqual(steps[0], [
    'format',
    [
      'yarn',
      '--cwd',
      'apps/command-center',
      'exec',
      'prettier',
      '--check',
      '--ignore-unknown',
      '--ignore-path',
      path.join(dir, '.prettierignore'),
      path.join(dir, 'CLAUDE.md'),
    ],
  ]);
});

const CHANGELOG_CHECK = fileURLToPath(new URL('./check-workspace-changelogs.mjs', import.meta.url));

/** A checkout with one @farmslot/* workspace, committed and published as origin/main. */
function notesRepo(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ci-local-notes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, content) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  };
  write('package.json', JSON.stringify({ private: true, workspaces: ['packages/*'] }));
  write('packages/a/package.json', JSON.stringify({ name: '@farmslot/a', version: '1.0.0' }));
  write('packages/a/CHANGELOG.md', '# Changelog\n\n## Unreleased\n');
  write('packages/a/src/index.ts', 'export const a = 1;\n');
  const git = (...args) => {
    const result = spawnSync(
      'git',
      ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', ...args],
      { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } },
    );
    assert.equal(result.status, 0, result.stderr);
  };
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-q', '--no-gpg-sign', '-m', 'chore: fixture');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const check = (...flags) => {
    const { GITHUB_EVENT_PATH: _event, ...env } = process.env;
    return spawnSync(process.execPath, [CHANGELOG_CHECK, ...flags], {
      cwd: root,
      encoding: 'utf8',
      env,
    });
  };
  return { root, write, check };
}

test('local CI checks the branch release notes, committed or not, before the parity guards', (t) => {
  const repo = notesRepo(t);
  const step = localPreflightSteps([], repo.root).find(([name]) => name === 'branch release notes');
  assert.deepEqual(step[1].slice(1), [
    'scripts/quality/check-workspace-changelogs.mjs',
    '--pr-diff',
    '--working-tree',
  ]);
  assert.ok(
    !localPreflightSteps(null, repo.root).some(([name]) => name === 'branch release notes'),
    'without a diff base there is no branch to check',
  );

  // An uncommitted source change: the committed diff is empty, so only the working tree shows it.
  repo.write('packages/a/src/index.ts', 'export const a = 2;\n');
  assert.equal(repo.check('--pr-diff').status, 0);
  const missing = repo.check('--pr-diff', '--working-tree');
  assert.equal(missing.status, 1, missing.stdout);
  assert.match(missing.stderr, /packages\/a code changed .* but it has no release note/);
  // A new, untracked fragment is the note.
  repo.write('packages/a/.changes/feat-local.md', '- Faster local checks.\n');
  const noted = repo.check('--pr-diff', '--working-tree');
  assert.equal(noted.status, 0, noted.stderr);
});

test('local CI rebuilds only the workspace dist/ that is stale, before the parity guards', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ci-local-dist-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, content) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  };
  const build = 'rm -rf dist && tsc --project tsconfig.json';
  for (const name of ['fresh', 'stale', 'unbuilt']) {
    write(
      `packages/${name}/package.json`,
      JSON.stringify({ name: `@f/${name}`, scripts: { build } }),
    );
    write(`packages/${name}/src/index.ts`, `export const ${name} = 1;\n`);
  }
  // A stand-in compiler that writes an empty build, so the fixture needs no TypeScript.
  write(
    'node_modules/.bin/tsc',
    '#!/bin/sh\nwhile [ "$1" != "--outDir" ]; do shift; done\nmkdir -p "$2"\n',
  );
  spawnSync('chmod', ['+x', path.join(root, 'node_modules/.bin/tsc')]);
  await buildDistAtomic(root, ['@f/fresh', '@f/stale'], () => {});
  const refresh = () =>
    localPreflightSteps(null, root).find(([name]) => name === 'refresh stale workspace dist');
  assert.equal(refresh(), undefined, 'every dist/ is current');

  write('packages/stale/src/index.ts', 'export const stale = 2;\n');
  assert.deepEqual(refresh()[1], ['node', 'scripts/build-dist-atomic.mjs', root, '@f/stale']);
  // A legacy dist/ without a recorded hash is stale too; a package never built is left alone.
  rmSync(path.join(root, 'packages/fresh/dist/.build-hash'));
  assert.deepEqual(refresh()[1].slice(3), ['@f/fresh', '@f/stale']);

  await buildDistAtomic(root, ['@f/fresh', '@f/stale'], () => {});
  assert.equal(refresh(), undefined);
  const byName = workspacePackages(root);
  assert.equal(
    readFileSync(path.join(root, 'packages/stale/dist/.build-hash'), 'utf8').trim(),
    inputHash(root, '@f/stale', byName),
  );
});
