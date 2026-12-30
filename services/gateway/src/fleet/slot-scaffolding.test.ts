import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildHandoffMetadata,
  builtinTerminalContract,
  writeTaskDir,
} from '@farmslot/agent-runtime';
import { isRecord, RECIPE_ACTION_MANIFEST_SCHEMA_URL } from '@farmslot/protocol';
import { createRecipeRunner, createStandardCoreAdapters } from '@farmslot/recipe-runner';
import { recordRecipeArtifactOwner } from '@farmslot/recipe-runner/runtime/artifact-owner';

import { runnerRuntimeDir } from '../../../../scripts/lib/runner-runtime.cjs';
import type { SlotVars } from '../core/config.js';

// Slot commands keep the environment from load time, so the cross-volume case needs its stub
// `df` on PATH first. It reports another device only for a path containing `cross-volume`.
const dfStub = mkdtempSync(path.join(tmpdir(), 'slot-scaffolding-df-'));
writeFileSync(
  path.join(dfStub, 'df'),
  `#!/bin/sh\nt="$2"; [ -d "$t" ] && t="$(cd "$t" && pwd -P)"\ncase "$t" in *cross-volume*) printf 'Filesystem\\n/dev/other\\n' ;; *) exec /bin/df "$@" ;; esac\n`,
);
chmodSync(path.join(dfStub, 'df'), 0o755);
process.env.PATH = `${dfStub}:${process.env.PATH}`;
test.after(() => rmSync(dfStub, { recursive: true, force: true }));

await import('../runtime/mock-pty.test-support.js');
const {
  archiveSlotScaffolding,
  cleanupSlotOwnedPaths,
  excludeSlotScaffolding,
  hasUserSlotChanges,
  SCAFFOLDING_TEXT_MAX_FILE_BYTES,
} = await import('./slot-scaffolding.js');
const { measureSlotRetention } = await import('./nested-checkouts.js');

function fixture(t: test.TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'slot-scaffolding-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  mkdirSync(repo);
  const vars = {
    slotId: 'fixture-slot',
    host: 'localhost',
    machine: 'fixture-node',
    sshTarget: '',
    remoteRepo: repo,
  } as SlotVars;
  return { root, repo, vars, destination: path.join(root, 'run-archive') };
}
function git(repo: string, ...args: string[]) {
  return execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-C',
      repo,
      ...args,
    ],
    { encoding: 'utf8' },
  ).trim();
}
async function execute(_vars: SlotVars, command: string) {
  const r = spawnSync('/bin/bash', ['-c', command], { encoding: 'utf8' });
  return { stdout: r.stdout, stderr: r.stderr, exitCode: r.status ?? 1 };
}
function unpack(directory: string, root: string) {
  const target = path.join(root, 'unpacked');
  mkdirSync(target);
  execFileSync('tar', ['-xf', path.join(directory, 'scaffolding.tar'), '-C', target]);
  return target;
}
function scaffolding(repo: string, task = '.task', runtime = '.agent') {
  mkdirSync(path.join(repo, task, 'qa/example'), { recursive: true });
  writeFileSync(path.join(repo, task, 'qa/example/TASK.md'), 'completed task');
  mkdirSync(path.join(repo, runtime, '.observability'), { recursive: true });
  writeFileSync(path.join(repo, runtime, '.observability/hooks.jsonl'), 'observations');
  mkdirSync(path.join(repo, runtime, 'browser'), { recursive: true });
  writeFileSync(path.join(repo, runtime, 'browser/profile.json'), 'warm resource');
  symlinkSync(`${runtime}/.observability`, path.join(repo, '.observability'));
}

const retiredSupport = {
  fixtures: {
    templates: [],
    owned_paths: [{ path: 'CLAUDE.local.md', state: 'retired' as const }],
  },
};

function cleanGitFixture(t: test.TestContext) {
  const f = fixture(t);
  git(f.repo, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(f.repo, 'README.md'), 'source');
  git(f.repo, 'add', 'README.md');
  git(f.repo, 'commit', '-qm', 'test: baseline');
  git(f.repo, 'remote', 'add', 'origin', f.repo);
  git(f.repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  return f;
}

test('retired declared farm files are not user changes before a slot is prepared', (t) => {
  const f = cleanGitFixture(t);
  writeFileSync(path.join(f.repo, 'CLAUDE.local.md'), 'retired farm context');
  const status = git(f.repo, 'status', '--porcelain', '-z', '--untracked-files=all');
  assert.equal(hasUserSlotChanges(status, retiredSupport), false);
  writeFileSync(path.join(f.repo, '.watchman-cookie-host-1-1'), '');
  const withCookie = git(f.repo, 'status', '--porcelain', '-z', '--untracked-files=all');
  assert.match(withCookie, /watchman-cookie/);
  assert.equal(hasUserSlotChanges(withCookie, retiredSupport), false);
  writeFileSync(path.join(f.repo, 'user.txt'), 'keep user work');
  assert.equal(
    hasUserSlotChanges(git(f.repo, 'status', '--porcelain', '-z'), retiredSupport),
    true,
  );
});

test('recovery probe ignores a declared retired file without a local exclude entry', async (t) => {
  const f = cleanGitFixture(t);
  writeFileSync(path.join(f.repo, 'CLAUDE.local.md'), 'retired farm context');
  const { workspaceProbeCommand } = await import('../methods/slot/workspace-probe.js');
  const command = workspaceProbeCommand(f.vars, retiredSupport, 'main');
  const result: unknown = JSON.parse(execFileSync('bash', ['-c', command], { encoding: 'utf8' }));
  assert.ok(result && typeof result === 'object' && 'dirtyCount' in result);
  assert.equal(result.dirtyCount, 0, 'a retired farm file must not strand recovery');
});

test('declared cleanup removes ignored support files but preserves tracked and undeclared work', async (t) => {
  const f = cleanGitFixture(t);
  const rules = path.join(f.repo, '.cursor/rules');
  mkdirSync(rules, { recursive: true });
  writeFileSync(path.join(rules, 'product.mdc'), 'product rule');
  git(f.repo, 'add', '.cursor/rules/product.mdc');
  git(f.repo, 'commit', '-qm', 'test: tracked product rule');
  writeFileSync(path.join(rules, 'product.mdc'), 'user edit');
  writeFileSync(path.join(rules, 'farm.mdc'), 'generated');
  writeFileSync(path.join(f.repo, 'CLAUDE.local.md'), 'retired');
  writeFileSync(path.join(f.repo, 'user.txt'), 'untracked user work');
  writeFileSync(path.join(f.repo, '.git/info/exclude'), 'CLAUDE.local.md\n.cursor/\n');
  const project = {
    fixtures: {
      owned_paths: [
        { path: 'CLAUDE.local.md', state: 'retired' as const },
        { path: '.cursor/rules', state: 'current' as const },
      ],
    },
  };
  let checks = 0;
  const removed = await cleanupSlotOwnedPaths(
    f.vars,
    project,
    {
      beforeRemove: async () => {
        checks++;
      },
    },
    execute,
  );
  assert.deepEqual(removed.sort(), ['.cursor/rules/farm.mdc', 'CLAUDE.local.md']);
  assert.equal(checks, 1);
  assert.equal(readFileSync(path.join(rules, 'product.mdc'), 'utf8'), 'user edit');
  assert.equal(readFileSync(path.join(f.repo, 'user.txt'), 'utf8'), 'untracked user work');
  assert.match(git(f.repo, 'status', '--porcelain'), /M \.cursor\/rules\/product\.mdc/);
  assert.equal(hasUserSlotChanges(git(f.repo, 'status', '--porcelain', '-z'), project), true);
});

test('retired-only cleanup leaves currently installed support files in place', async (t) => {
  const f = cleanGitFixture(t);
  writeFileSync(path.join(f.repo, 'current.md'), 'current');
  writeFileSync(path.join(f.repo, 'retired.md'), 'retired');
  const project = {
    fixtures: {
      owned_paths: [
        { path: 'current.md', state: 'current' as const },
        { path: 'retired.md', state: 'retired' as const },
      ],
    },
  };
  assert.deepEqual(await cleanupSlotOwnedPaths(f.vars, project, { retiredOnly: true }, execute), [
    'retired.md',
  ]);
  assert.equal(readFileSync(path.join(f.repo, 'current.md'), 'utf8'), 'current');
});

test('declaring a tracked file never hides or deletes its edits', async (t) => {
  const f = cleanGitFixture(t);
  writeFileSync(path.join(f.repo, 'CLAUDE.local.md'), 'tracked');
  git(f.repo, 'add', 'CLAUDE.local.md');
  git(f.repo, 'commit', '-qm', 'test: tracked context');
  writeFileSync(path.join(f.repo, 'CLAUDE.local.md'), 'user edit');
  assert.equal(
    hasUserSlotChanges(git(f.repo, 'status', '--porcelain', '-z'), retiredSupport),
    true,
  );
  assert.deepEqual(await cleanupSlotOwnedPaths(f.vars, retiredSupport, {}, execute), []);
  assert.equal(readFileSync(path.join(f.repo, 'CLAUDE.local.md'), 'utf8'), 'user edit');
});

test('cleanup refuses an escaping parent before removing any declared file', async (t) => {
  const f = cleanGitFixture(t);
  const outside = path.join(f.root, 'outside');
  mkdirSync(outside);
  writeFileSync(path.join(outside, 'support.md'), 'keep outside');
  symlinkSync(outside, path.join(f.repo, 'linked'));
  writeFileSync(path.join(f.repo, 'CLAUDE.local.md'), 'keep until safe');
  const project = {
    fixtures: {
      owned_paths: [
        ...retiredSupport.fixtures.owned_paths,
        { path: 'linked/support.md', state: 'retired' as const },
      ],
    },
  };
  await assert.rejects(
    cleanupSlotOwnedPaths(f.vars, project, {}, execute),
    /parent escapes checkout/,
  );
  assert.ok(existsSync(path.join(f.repo, 'CLAUDE.local.md')));
  assert.equal(readFileSync(path.join(outside, 'support.md'), 'utf8'), 'keep outside');
});

test('cleanup unlinks a declared support link without deleting its target', async (t) => {
  const f = cleanGitFixture(t);
  const outside = path.join(f.root, 'outside.md');
  writeFileSync(outside, 'keep target');
  symlinkSync(outside, path.join(f.repo, 'CLAUDE.local.md'));
  assert.deepEqual(await cleanupSlotOwnedPaths(f.vars, retiredSupport, {}, execute), [
    'CLAUDE.local.md',
  ]);
  assert.equal(readFileSync(outside, 'utf8'), 'keep target');
});

test('cleanup preserves a nested repository and reports why it remains', async (t) => {
  const f = cleanGitFixture(t);
  const nested = path.join(f.repo, 'support/nested');
  mkdirSync(nested, { recursive: true });
  git(nested, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(nested, 'unique.txt'), 'unique work');
  git(nested, 'add', 'unique.txt');
  git(nested, 'commit', '-qm', 'test: unique nested work');
  const project = { fixtures: { owned_paths: [{ path: 'support', state: 'retired' as const }] } };
  await assert.rejects(cleanupSlotOwnedPaths(f.vars, project, {}, execute), /remain untracked/);
  assert.equal(readFileSync(path.join(nested, 'unique.txt'), 'utf8'), 'unique work');
  assert.equal(git(nested, 'log', '-1', '--format=%s'), 'test: unique nested work');
});

test('unreadable HEAD metadata prevents support cleanup', async (t) => {
  const f = cleanGitFixture(t);
  writeFileSync(path.join(f.repo, 'CLAUDE.local.md'), 'keep until Git is verified');
  writeFileSync(path.join(f.repo, '.git/refs/heads/main'), '9'.repeat(40) + '\n');
  await assert.rejects(
    cleanupSlotOwnedPaths(f.vars, retiredSupport, {}, execute),
    /cleanup failed|valid object|bad object|tree/i,
  );
  assert.equal(
    readFileSync(path.join(f.repo, 'CLAUDE.local.md'), 'utf8'),
    'keep until Git is verified',
  );
});

test('an empty retired selection cannot turn into an unrestricted Git clean', async (t) => {
  const f = cleanGitFixture(t);
  const project = {
    fixtures: { owned_paths: [{ path: 'current.md', state: 'current' as const }] },
  };
  writeFileSync(path.join(f.repo, 'current.md'), 'keep current');
  let executed = false;
  assert.deepEqual(
    await cleanupSlotOwnedPaths(f.vars, project, { retiredOnly: true }, async () => {
      executed = true;
      throw new Error('unexpected cleanup');
    }),
    [],
  );
  assert.equal(executed, false);
  assert.ok(existsSync(path.join(f.repo, 'current.md')));
});

test('packs without a declaration keep legacy filtering and cleanup behavior', async (t) => {
  const f = cleanGitFixture(t);
  writeFileSync(path.join(f.repo, 'CLAUDE.local.md'), 'legacy unknown file');
  assert.equal(hasUserSlotChanges('?? .agent/generated.md\0'), false);
  assert.equal(hasUserSlotChanges('?? CLAUDE.local.md\0'), true);
  let executed = false;
  assert.deepEqual(
    await cleanupSlotOwnedPaths(f.vars, {}, {}, async () => {
      executed = true;
      throw new Error('unexpected cleanup');
    }),
    [],
  );
  assert.equal(executed, false);
  assert.ok(existsSync(path.join(f.repo, 'CLAUDE.local.md')));
});

test('prepare appends exclusions idempotently to the linked worktree Git file', async (t) => {
  const f = fixture(t);
  git(f.repo, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(f.repo, 'base'), 'base');
  git(f.repo, 'add', 'base');
  git(f.repo, 'commit', '-qm', 'base');
  const linked = path.join(f.root, 'linked');
  git(f.repo, 'worktree', 'add', '-q', '-b', 'slot', linked);
  const exclude = path.join(f.repo, '.git/info/exclude');
  writeFileSync(exclude, '/operator-file\n');
  const vars = { ...f.vars, remoteRepo: linked };
  assert.equal(await excludeSlotScaffolding(vars, {}, execute), true);
  const first = readFileSync(exclude, 'utf8');
  assert.equal(await excludeSlotScaffolding(vars, {}, execute), true);
  assert.equal(readFileSync(exclude, 'utf8'), first);
  assert.ok(first.includes('/operator-file'));
  scaffolding(linked);
  writeFileSync(path.join(linked, 'user.txt'), 'user work');
  assert.equal(git(linked, 'status', '--porcelain'), '?? user.txt');
});

test('teardown archives tasks and real observations before removing their compatibility link', async (t) => {
  const f = fixture(t);
  git(f.repo, 'init', '-q', '-b', 'main');
  scaffolding(f.repo);
  await excludeSlotScaffolding(f.vars, {}, execute);
  const result = await archiveSlotScaffolding(
    f.vars,
    {},
    {
      destination: f.destination,
      taskRelativeDir: 'qa/example',
      beforeRemove: async () => undefined,
    },
  );
  git(f.repo, 'clean', '-fd');
  const archived = unpack(result.directory, f.root);
  assert.equal(
    readFileSync(path.join(archived, '.task/qa/example/TASK.md'), 'utf8'),
    'completed task',
  );
  assert.equal(
    readFileSync(path.join(archived, '.agent/.observability/hooks.jsonl'), 'utf8'),
    'observations',
  );
  assert.equal(
    readFileSync(path.join(f.repo, '.agent/browser/profile.json'), 'utf8'),
    'warm resource',
  );
  assert.equal(existsSync(path.join(f.repo, '.task/qa/example')), false);
  assert.equal(existsSync(path.join(f.repo, '.observability')), false);
});

// F313: a release copies nothing back; evidence was pulled into the artifact mirror when the run
// completed. A task holding a 14 GB build (sparse here) keeps only its small text.
test('a release keeps only the small text of a 14 GB task', async (t) => {
  const f = fixture(t);
  git(f.repo, 'init', '-q', '-b', 'main');
  scaffolding(f.repo);
  const task = path.join(f.repo, '.task/qa/example');
  mkdirSync(path.join(task, 'artifacts/recipe-runs/run-1'), { recursive: true });
  writeFileSync(path.join(task, 'artifacts/report.md'), 'report');
  writeFileSync(path.join(task, 'artifacts/recipe-runs/run-1/result.json'), '{}');
  writeFileSync(path.join(task, 'artifacts/recipe-runs/run-1/recipe-run.mp4'), 'video');
  const sized = (relative: string, bytes: number) => {
    writeFileSync(path.join(task, relative), '');
    truncateSync(path.join(task, relative), bytes);
  };
  sized('artifacts/app-release.aab', 14 * 1024 ** 3);
  sized('metro.log', SCAFFOLDING_TEXT_MAX_FILE_BYTES + 1);
  const result = await archiveSlotScaffolding(
    f.vars,
    {},
    {
      destination: f.destination,
      taskRelativeDir: 'qa/example',
      beforeRemove: async () => undefined,
    },
  );
  assert.ok(statSync(path.join(result.directory, 'scaffolding.tar')).size < 1024 ** 2);
  const archived = unpack(result.directory, f.root);
  for (const kept of ['TASK.md', 'artifacts/report.md', 'artifacts/recipe-runs/run-1/result.json'])
    assert.ok(existsSync(path.join(archived, '.task/qa/example', kept)), kept);
  for (const dropped of [
    'artifacts/app-release.aab',
    'artifacts/recipe-runs/run-1/recipe-run.mp4',
    'metro.log',
  ])
    assert.equal(existsSync(path.join(archived, '.task/qa/example', dropped)), false, dropped);
  assert.equal(
    readFileSync(path.join(archived, '.agent/.observability/hooks.jsonl'), 'utf8'),
    'observations',
  );
  assert.equal(existsSync(task), false);
});

// F310: macpro-audiolab-4's task held a worker's 14 GB baseline checkout (node_modules and Android
// builds), and packing it outlasted the 120 s tar budget, so the slot stayed held. Stub sizes.
function baselineCheckout(f: ReturnType<typeof fixture>, retention = 'retention') {
  const origin = path.join(f.root, 'origin.git');
  git(f.root, 'init', '-q', '--bare', '-b', 'main', origin);
  const seed = path.join(f.root, 'seed');
  mkdirSync(seed);
  git(seed, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(seed, '.gitignore'), 'node_modules/\nbuild/\n');
  writeFileSync(path.join(seed, 'README.md'), 'baseline');
  git(seed, 'add', '.');
  git(seed, 'commit', '-q', '-m', 'seed');
  git(seed, 'push', '-q', origin, 'main');
  const checkouts = path.join(f.repo, '.task/qa/example/checkouts');
  mkdirSync(checkouts, { recursive: true });
  // On a slot host this is $HOME/slot-retained.
  mkdirSync(path.join(f.root, retention));
  return { origin, checkouts, retainedBase: path.join(f.root, retention, 'slot-retained') };
}

function withBuildOutputs(checkout: string) {
  mkdirSync(path.join(checkout, 'apps/playground/node_modules/pkg'), { recursive: true });
  writeFileSync(path.join(checkout, 'apps/playground/node_modules/pkg/index.js'), 'dependency');
  mkdirSync(path.join(checkout, 'apps/sherpa-voice/android/app/build/outputs'), {
    recursive: true,
  });
  writeFileSync(path.join(checkout, 'apps/sherpa-voice/android/app/build/outputs/app.apk'), 'apk');
}

function release(f: ReturnType<typeof fixture>, retainedBase: string) {
  return archiveSlotScaffolding(
    f.vars,
    {},
    {
      destination: f.destination,
      taskRelativeDir: 'qa/example',
      beforeRemove: async () => undefined,
      retainedBase,
    },
  );
}

type Skipped = Array<{
  path: string;
  kind: string;
  sizeBytes: number;
  retainedAt?: string;
  linkedWorktree?: boolean;
  dirtyFiles?: number;
  stashes?: number;
  remote?: string;
  head?: string;
}>;

test('a release moves a nested checkout aside and lists build outputs instead of packing them', async (t) => {
  const f = fixture(t);
  git(f.repo, 'init', '-q', '-b', 'main');
  scaffolding(f.repo);
  const { origin, checkouts, retainedBase } = baselineCheckout(f);
  const baseline = path.join(checkouts, 'baseline');
  git(f.root, 'clone', '-q', origin, baseline);
  withBuildOutputs(baseline);
  const task = path.join(f.repo, '.task/qa/example');
  mkdirSync(path.join(task, 'app/android/app/build'), { recursive: true });
  writeFileSync(path.join(task, 'app/android/app/build/classes.dex'), 'built');
  mkdirSync(path.join(task, 'tools/node_modules/tool'), { recursive: true });
  writeFileSync(path.join(task, 'tools/node_modules/tool/index.js'), 'dependency');
  await excludeSlotScaffolding(f.vars, {}, execute);
  const result = await release(f, retainedBase);
  const archived = unpack(result.directory, f.root);
  assert.equal(
    readFileSync(path.join(archived, '.task/qa/example/TASK.md'), 'utf8'),
    'completed task',
  );
  for (const rebuilt of ['checkouts/baseline', 'app/android/app/build', 'tools/node_modules'])
    assert.equal(existsSync(path.join(archived, '.task/qa/example', rebuilt)), false, rebuilt);
  const { skipped } = JSON.parse(
    readFileSync(path.join(result.directory, 'manifest.json'), 'utf8'),
  ) as {
    skipped: Skipped;
  };
  assert.deepEqual(skipped.map((entry) => [entry.kind, entry.path]).sort(), [
    ['checkout', '.task/qa/example/checkouts/baseline'],
    ['rebuildable', '.task/qa/example/app/android/app/build'],
    ['rebuildable', '.task/qa/example/tools/node_modules'],
  ]);
  const checkout = skipped.find((entry) => entry.kind === 'checkout')!;
  assert.equal(checkout.remote, origin);
  assert.equal(checkout.head, git(origin, 'rev-parse', 'main'));
  assert.ok(checkout.retainedAt?.startsWith(path.join(retainedBase, 'fixture-slot')));
  // Nothing in the checkout is lost, its build outputs included.
  assert.equal(readFileSync(path.join(checkout.retainedAt!, 'README.md'), 'utf8'), 'baseline');
  assert.ok(
    existsSync(path.join(checkout.retainedAt!, 'apps/playground/node_modules/pkg/index.js')),
  );
  const retained = await measureSlotRetention(f.vars, retainedBase);
  assert.equal(retained?.items, 1);
  assert.ok((retained?.bytes ?? 0) > 0);
  assert.equal(existsSync(task), false, 'the released task is removed');
});

test('a checkout with a stash, untracked and ignored files moves intact', async (t) => {
  const f = fixture(t);
  git(f.repo, 'init', '-q', '-b', 'main');
  scaffolding(f.repo);
  const { origin, checkouts, retainedBase } = baselineCheckout(f);
  const work = path.join(checkouts, 'work');
  git(f.root, 'clone', '-q', origin, work);
  writeFileSync(path.join(work, 'README.md'), 'stashed edit');
  git(work, 'stash', '-q');
  writeFileSync(path.join(work, 'notes.md'), 'untracked notes');
  writeFileSync(path.join(work, '.git/info/exclude'), 'recordings/\n');
  mkdirSync(path.join(work, 'recordings'));
  writeFileSync(path.join(work, 'recordings/take.wav'), 'ignored recording');
  await excludeSlotScaffolding(f.vars, {}, execute);
  const result = await release(f, retainedBase);
  const { skipped } = JSON.parse(
    readFileSync(path.join(result.directory, 'manifest.json'), 'utf8'),
  ) as {
    skipped: Skipped;
  };
  const moved = skipped.find((entry) => entry.kind === 'checkout')!;
  assert.equal(moved.stashes, 1);
  assert.equal(moved.dirtyFiles, 1, 'the untracked notes');
  assert.equal(readFileSync(path.join(moved.retainedAt!, 'notes.md'), 'utf8'), 'untracked notes');
  assert.equal(
    readFileSync(path.join(moved.retainedAt!, 'recordings/take.wav'), 'utf8'),
    'ignored recording',
  );
  assert.match(git(moved.retainedAt!, 'stash', 'list'), /stash@\{0\}/);
});

test('a moved linked worktree stays registered at its new path', async (t) => {
  const f = fixture(t);
  git(f.repo, 'init', '-q', '-b', 'main');
  scaffolding(f.repo);
  const { origin, checkouts, retainedBase } = baselineCheckout(f);
  const main = path.join(f.root, 'canonical');
  git(f.root, 'clone', '-q', origin, main);
  const linked = path.join(checkouts, 'baseline');
  git(main, 'worktree', 'add', '-q', '--detach', linked, 'main');
  await excludeSlotScaffolding(f.vars, {}, execute);
  const result = await release(f, retainedBase);
  const { skipped } = JSON.parse(
    readFileSync(path.join(result.directory, 'manifest.json'), 'utf8'),
  ) as {
    skipped: Skipped;
  };
  const moved = skipped.find((entry) => entry.kind === 'checkout')!;
  assert.equal(moved.linkedWorktree, true);
  const worktrees = git(main, 'worktree', 'list', '--porcelain');
  assert.match(worktrees, new RegExp(`worktree ${realpathSync(moved.retainedAt!)}\n`));
  assert.doesNotMatch(worktrees, /prunable/);
  assert.equal(git(moved.retainedAt!, 'rev-parse', 'HEAD'), git(origin, 'rev-parse', 'main'));
});

test('a nested checkout that would cross a volume keeps the task and refuses release', async (t) => {
  const f = fixture(t);
  git(f.repo, 'init', '-q', '-b', 'main');
  scaffolding(f.repo);
  // The stub df puts this retention directory on another device than the slot repository.
  const { origin, checkouts, retainedBase } = baselineCheckout(f, 'cross-volume');
  git(f.root, 'clone', '-q', origin, path.join(checkouts, 'baseline'));
  await excludeSlotScaffolding(f.vars, {}, execute);
  await assert.rejects(
    release(f, retainedBase),
    /cannot be moved aside: .*cross-volume.* is not on the volume of/,
  );
  assert.equal(readFileSync(path.join(checkouts, 'baseline/README.md'), 'utf8'), 'baseline');
  assert.equal(
    readFileSync(path.join(f.repo, '.task/qa/example/TASK.md'), 'utf8'),
    'completed task',
  );
});

test('a clone and its own linked worktree move together and stay connected', async (t) => {
  const f = fixture(t);
  git(f.repo, 'init', '-q', '-b', 'main');
  scaffolding(f.repo);
  const { origin, checkouts, retainedBase } = baselineCheckout(f);
  // A worker clones the source, then adds a baseline worktree of that clone next to it.
  const source = path.join(checkouts, 'source');
  git(f.root, 'clone', '-q', origin, source);
  git(source, 'worktree', 'add', '-q', '--detach', path.join(checkouts, 'baseline'), 'main');
  await excludeSlotScaffolding(f.vars, {}, execute);
  const result = await release(f, retainedBase);
  const { skipped } = JSON.parse(
    readFileSync(path.join(result.directory, 'manifest.json'), 'utf8'),
  ) as {
    skipped: Skipped;
  };
  const at = (name: string) =>
    skipped.find((entry) => entry.path.endsWith(`checkouts/${name}`))!.retainedAt!;
  const worktrees = git(at('source'), 'worktree', 'list', '--porcelain');
  assert.match(worktrees, new RegExp(`worktree ${realpathSync(at('baseline'))}\n`));
  assert.doesNotMatch(worktrees, /prunable/);
  assert.equal(git(at('baseline'), 'rev-parse', 'HEAD'), git(origin, 'rev-parse', 'main'));
  const retained = await measureSlotRetention(f.vars, retainedBase);
  assert.equal(retained?.items, 2);
  assert.ok((retained?.bytes ?? 0) > 0);
});

test('a clone under the configured task root and its worktree under the legacy one stay connected', async (t) => {
  const f = fixture(t);
  git(f.repo, 'init', '-q', '-b', 'main');
  scaffolding(f.repo);
  const project = { task_dir: 'support/tasks', paths: { runtime_dir: '.agent' } };
  const { origin, checkouts, retainedBase } = baselineCheckout(f);
  const source = path.join(f.repo, 'support/tasks/qa/example/checkouts/source');
  mkdirSync(path.dirname(source), { recursive: true });
  git(f.root, 'clone', '-q', origin, source);
  git(source, 'worktree', 'add', '-q', '--detach', path.join(checkouts, 'baseline'), 'main');
  await excludeSlotScaffolding(f.vars, project, execute);
  const result = await archiveSlotScaffolding(f.vars, project, {
    destination: f.destination,
    taskRelativeDir: 'qa/example',
    beforeRemove: async () => undefined,
    retainedBase,
  });
  const { skipped } = JSON.parse(
    readFileSync(path.join(result.directory, 'manifest.json'), 'utf8'),
  ) as {
    skipped: Skipped;
  };
  const at = (name: string) =>
    skipped.find((entry) => entry.path.endsWith(`checkouts/${name}`))!.retainedAt!;
  const worktrees = git(at('source'), 'worktree', 'list', '--porcelain');
  assert.match(worktrees, new RegExp(`worktree ${realpathSync(at('baseline'))}\n`));
  assert.doesNotMatch(worktrees, /prunable/);
  assert.equal(git(at('baseline'), 'rev-parse', 'HEAD'), git(origin, 'rev-parse', 'main'));
});

test('a retention directory linked onto another volume refuses the move', async (t) => {
  const f = fixture(t);
  git(f.repo, 'init', '-q', '-b', 'main');
  scaffolding(f.repo);
  const { origin, checkouts, retainedBase } = baselineCheckout(f);
  git(f.root, 'clone', '-q', origin, path.join(checkouts, 'baseline'));
  // An operator relocated the retention directory: it exists, as a link to another volume.
  const elsewhere = path.join(f.root, 'cross-volume-disk');
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, retainedBase);
  await excludeSlotScaffolding(f.vars, {}, execute);
  await assert.rejects(
    release(f, retainedBase),
    /cannot be moved aside: .* is not on the volume of/,
  );
  assert.equal(readFileSync(path.join(checkouts, 'baseline/README.md'), 'utf8'), 'baseline');
});

// F310: a retry loop ran several collections for audiolab-6 at once, each streaming a 6 GB
// archive into macwork's last free space.
test('a second collection for the same slot refuses while the first runs', async (t) => {
  const f = fixture(t);
  scaffolding(f.repo);
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => (resume = resolve));
  let reachedRemove!: () => void;
  const removing = new Promise<void>((resolve) => (reachedRemove = resolve));
  const first = archiveSlotScaffolding(
    f.vars,
    {},
    {
      destination: f.destination,
      taskRelativeDir: 'qa/example',
      beforeRemove: async () => {
        reachedRemove();
        await paused;
      },
    },
  );
  await removing;
  await assert.rejects(
    archiveSlotScaffolding(
      f.vars,
      {},
      {
        destination: f.destination,
        taskRelativeDir: 'qa/example',
        beforeRemove: async () => undefined,
      },
    ),
    /A scaffolding collection for fixture-slot is already running/,
  );
  resume();
  assert.equal((await first).roots > 0, true);
});

test('an archive over the size limit refuses before download and leaves nothing behind', async (t) => {
  const f = fixture(t);
  scaffolding(f.repo);
  await assert.rejects(
    archiveSlotScaffolding(
      f.vars,
      {},
      {
        destination: f.destination,
        taskRelativeDir: 'qa/example',
        beforeRemove: async () => undefined,
        maxArchiveBytes: 1,
      },
    ),
    /Scaffolding archive is \d+ MB, over the \d+ MB limit/,
  );
  assert.equal(existsSync(f.destination), false, 'no archive directory or partial download');
  assert.equal(
    readFileSync(path.join(f.repo, '.task/qa/example/TASK.md'), 'utf8'),
    'completed task',
  );
});

test('a collection that fails after its download leaves no partial archive', async (t) => {
  const f = fixture(t);
  scaffolding(f.repo);
  const obs = path.join(runnerRuntimeDir(f.repo), '.observability');
  mkdirSync(obs, { recursive: true });
  writeFileSync(path.join(obs, 'unreadable.jsonl'), 'observations');
  chmodSync(path.join(obs, 'unreadable.jsonl'), 0o000);
  await assert.rejects(
    archiveSlotScaffolding(
      f.vars,
      {},
      {
        destination: f.destination,
        taskRelativeDir: 'qa/example',
        beforeRemove: async () => undefined,
      },
    ),
    /Cannot pack runner observations/,
  );
  assert.deepEqual(existsSync(f.destination) ? readdirSync(f.destination) : [], []);
  assert.equal(
    readFileSync(path.join(f.repo, '.task/qa/example/TASK.md'), 'utf8'),
    'completed task',
  );
});

test('the configured and the legacy task root both keep their text and drop binaries', async (t) => {
  const f = fixture(t);
  scaffolding(f.repo);
  mkdirSync(path.join(f.repo, '.task/qa/example/artifacts'), { recursive: true });
  writeFileSync(path.join(f.repo, '.task/qa/example/artifacts/legacy.json'), 'legacy evidence');
  mkdirSync(path.join(f.repo, 'support/tasks/qa/example/artifacts'), { recursive: true });
  writeFileSync(path.join(f.repo, 'support/tasks/qa/example/TASK.md'), 'current task');
  writeFileSync(path.join(f.repo, 'support/tasks/qa/example/artifacts/copied.bin'), 'collected');
  const project = { task_dir: 'support/tasks', paths: { runtime_dir: '.agent' } };
  const result = await archiveSlotScaffolding(f.vars, project, {
    destination: f.destination,
    taskRelativeDir: 'qa/example',
    beforeRemove: async () => undefined,
  });
  const archived = unpack(result.directory, f.root);
  assert.equal(
    readFileSync(path.join(archived, '.task/qa/example/artifacts/legacy.json'), 'utf8'),
    'legacy evidence',
  );
  assert.equal(existsSync(path.join(archived, 'support/tasks/qa/example/artifacts')), false);
  assert.equal(
    readFileSync(path.join(archived, 'support/tasks/qa/example/TASK.md'), 'utf8'),
    'current task',
  );
});

test('a shared task/runtime namespace keeps warm files outside the released task', async (t) => {
  const f = fixture(t);
  scaffolding(f.repo, '.runtime', '.runtime');
  const project = { task_dir: '.runtime', paths: { runtime_dir: '.runtime' } };
  await archiveSlotScaffolding(f.vars, project, {
    destination: f.destination,
    taskRelativeDir: 'qa/example',
    beforeRemove: async () => undefined,
  });
  assert.equal(
    readFileSync(path.join(f.repo, '.runtime/browser/profile.json'), 'utf8'),
    'warm resource',
  );
  assert.equal(existsSync(path.join(f.repo, '.runtime/qa/example')), false);
});

test('failed collection retains every original before teardown cleanup', async (t) => {
  const f = fixture(t);
  scaffolding(f.repo);
  const outside = path.join(f.root, 'outside');
  mkdirSync(outside);
  writeFileSync(path.join(outside, 'user.txt'), 'outside user data');
  rmSync(path.join(f.repo, '.agent'), { recursive: true });
  symlinkSync(outside, path.join(f.repo, '.agent'));
  mkdirSync(path.join(outside, '.observability'));
  writeFileSync(path.join(outside, '.observability/hooks.jsonl'), 'observations');
  await assert.rejects(
    archiveSlotScaffolding(
      f.vars,
      {},
      { destination: f.destination, taskRelativeDir: null, beforeRemove: async () => undefined },
    ),
    /Scaffolding parent escapes slot repository/,
  );
  assert.equal(
    readFileSync(path.join(f.repo, '.task/qa/example/TASK.md'), 'utf8'),
    'completed task',
  );
  assert.equal(
    readFileSync(path.join(f.repo, '.agent/.observability/hooks.jsonl'), 'utf8'),
    'observations',
  );
  assert.equal(readFileSync(path.join(outside, 'user.txt'), 'utf8'), 'outside user data');
});

test('a rival claim prevents deleting the collected sources', async (t) => {
  const f = fixture(t);
  scaffolding(f.repo);
  await assert.rejects(
    archiveSlotScaffolding(
      f.vars,
      {},
      {
        destination: f.destination,
        taskRelativeDir: null,
        beforeRemove: async () => {
          throw new Error('owner changed');
        },
      },
    ),
    /owner changed/,
  );
  assert.equal(
    readFileSync(path.join(f.repo, '.task/qa/example/TASK.md'), 'utf8'),
    'completed task',
  );
  assert.equal(existsSync(path.join(f.repo, '.observability')), true);
});

test('an archive destination failure preserves all slot scaffolding', async (t) => {
  const f = fixture(t);
  scaffolding(f.repo);
  writeFileSync(f.destination, 'not a directory');
  await assert.rejects(
    archiveSlotScaffolding(
      f.vars,
      {},
      { destination: f.destination, taskRelativeDir: null, beforeRemove: async () => undefined },
    ),
    /ENOTDIR|EEXIST/,
  );
  assert.equal(
    readFileSync(path.join(f.repo, '.task/qa/example/TASK.md'), 'utf8'),
    'completed task',
  );
  assert.equal(
    readFileSync(path.join(f.repo, '.agent/.observability/hooks.jsonl'), 'utf8'),
    'observations',
  );
});

test('configured paths also collect scaffolding left in legacy default namespaces', async (t) => {
  const f = fixture(t);
  scaffolding(f.repo);
  mkdirSync(path.join(f.repo, 'support/tasks/qa/example'), { recursive: true });
  writeFileSync(path.join(f.repo, 'support/tasks/qa/example/TASK.md'), 'current task');
  mkdirSync(path.join(f.repo, '.runtime/.observability'), { recursive: true });
  writeFileSync(path.join(f.repo, '.runtime/.observability/hooks.jsonl'), 'current observations');
  const project = { task_dir: 'support/tasks', paths: { runtime_dir: '.runtime' } };
  const result = await archiveSlotScaffolding(f.vars, project, {
    destination: f.destination,
    taskRelativeDir: 'qa/example',
    beforeRemove: async () => undefined,
  });
  const archived = unpack(result.directory, f.root);
  assert.equal(
    readFileSync(path.join(archived, '.task/qa/example/TASK.md'), 'utf8'),
    'completed task',
  );
  assert.equal(
    readFileSync(path.join(archived, '.agent/.observability/hooks.jsonl'), 'utf8'),
    'observations',
  );
  assert.equal(
    readFileSync(path.join(archived, 'support/tasks/qa/example/TASK.md'), 'utf8'),
    'current task',
  );
  assert.equal(
    readFileSync(path.join(f.repo, '.agent/browser/profile.json'), 'utf8'),
    'warm resource',
  );
});

test('releasing one task retains a parked sibling task and its evidence', async (t) => {
  const f = fixture(t);
  scaffolding(f.repo);
  mkdirSync(path.join(f.repo, '.task/qa/parked/artifacts'), { recursive: true });
  writeFileSync(path.join(f.repo, '.task/qa/parked/TASK.md'), 'parked task');
  writeFileSync(path.join(f.repo, '.task/qa/parked/artifacts/evidence.txt'), 'parked evidence');
  const result = await archiveSlotScaffolding(
    f.vars,
    {},
    {
      destination: f.destination,
      taskRelativeDir: 'qa/example',
      beforeRemove: async () => undefined,
    },
  );
  assert.equal(readFileSync(path.join(f.repo, '.task/qa/parked/TASK.md'), 'utf8'), 'parked task');
  assert.equal(
    readFileSync(path.join(f.repo, '.task/qa/parked/artifacts/evidence.txt'), 'utf8'),
    'parked evidence',
  );
  assert.equal(existsSync(path.join(f.repo, '.task/qa/example')), false);
  const contents = execFileSync('tar', ['-tf', path.join(result.directory, 'scaffolding.tar')], {
    encoding: 'utf8',
  });
  assert.doesNotMatch(contents, /qa\/parked/);
});

test('a release without a task path retains the shared task root', async (t) => {
  const f = fixture(t);
  scaffolding(f.repo);
  await archiveSlotScaffolding(
    f.vars,
    {},
    { destination: f.destination, taskRelativeDir: null, beforeRemove: async () => undefined },
  );
  assert.equal(
    readFileSync(path.join(f.repo, '.task/qa/example/TASK.md'), 'utf8'),
    'completed task',
  );
});

test('release archives external observations as bytes and clears them while retaining the runner home', async (t) => {
  const f = fixture(t);
  const runtime = runnerRuntimeDir(f.repo);
  const obs = path.join(runtime, '.observability');
  mkdirSync(path.join(obs, 'sessions'), { recursive: true });
  writeFileSync(path.join(obs, 'hooks.jsonl'), 'retained hooks');
  writeFileSync(path.join(obs, 'sessions/session.json'), 'retained session');
  mkdirSync(path.join(runtime, 'codex-home'), { recursive: true });
  writeFileSync(path.join(runtime, 'codex-home/history.jsonl'), 'history');
  mkdirSync(path.join(f.repo, '.agent'), { recursive: true });
  symlinkSync(obs, path.join(f.repo, '.agent/.observability'));
  symlinkSync(obs, path.join(f.repo, '.observability'));
  const result = await archiveSlotScaffolding(
    f.vars,
    {},
    { destination: f.destination, taskRelativeDir: null, beforeRemove: async () => undefined },
  );
  const extracted = path.join(f.root, 'observations');
  mkdirSync(extracted);
  execFileSync('tar', [
    '-xf',
    path.join(result.directory, 'runner-observability.tar'),
    '-C',
    extracted,
  ]);
  assert.equal(readFileSync(path.join(extracted, 'hooks.jsonl'), 'utf8'), 'retained hooks');
  assert.equal(
    readFileSync(path.join(extracted, 'sessions/session.json'), 'utf8'),
    'retained session',
  );
  assert.equal(existsSync(obs), false);
  assert.equal(readFileSync(path.join(runtime, 'codex-home/history.jsonl'), 'utf8'), 'history');
});

for (const homeRelative of [false, true]) {
  test(`release archives configured ${homeRelative ? 'home-relative' : 'absolute'} runtime bytes`, async (t) => {
    const f = fixture(t);
    const beforeHome = process.env.HOME;
    try {
      process.env.HOME = f.root;
      const runtime = path.join(f.root, 'state');
      const obs = path.join(runtime, '.observability');
      mkdirSync(obs, { recursive: true });
      writeFileSync(path.join(obs, 'hooks.jsonl'), 'configured hooks');
      const result = await archiveSlotScaffolding(
        f.vars,
        { paths: { runtime_dir: homeRelative ? '~/state' : runtime } },
        { destination: f.destination, taskRelativeDir: null, beforeRemove: async () => undefined },
      );
      const extracted = path.join(f.root, 'extracted-observations');
      mkdirSync(extracted);
      execFileSync('tar', [
        '-xf',
        path.join(result.directory, 'runner-observability.tar'),
        '-C',
        extracted,
      ]);
      assert.equal(readFileSync(path.join(extracted, 'hooks.jsonl'), 'utf8'), 'configured hooks');
      assert.equal(existsSync(obs), false);
    } finally {
      if (beforeHome === undefined) delete process.env.HOME;
      else process.env.HOME = beforeHome;
    }
  });
}

async function recipeBucket(
  repo: string,
  runId: string,
  kind: 'calls' | 'runs',
  name: string,
): Promise<{ bucket: string; taskFile: string; bytes: Buffer }> {
  const taskDir = path.join(repo, '.task', 'fix', runId);
  const contract = builtinTerminalContract('dev');
  const taskFile = path.join(taskDir, 'TASK.md');
  if (!existsSync(taskFile))
    await writeTaskDir({
      taskDir,
      taskMarkdown: '# Fixture task\n',
      checklistMarkdown: null,
      handoff: buildHandoffMetadata({
        attemptId: runId,
        surface: 'farmslot',
        project: 'fixture',
        flow: 'dev',
        title: 'Own recipe outputs',
        sourceKind: 'text',
        terminalContract: contract,
      }),
      terminalContract: contract,
    });
  const previous = process.env.FARMSLOT_TASK_FILE;
  process.env.FARMSLOT_TASK_FILE = taskFile;
  const bucket = path.join(repo, 'temp', 'recipe', kind, name);
  mkdirSync(bucket, { recursive: true });
  try {
    const runner = createRecipeRunner({
      actionManifest: {
        $schema: RECIPE_ACTION_MANIFEST_SCHEMA_URL,
        actions: { end: { description: 'Finish', examples: [{ action: 'end', status: 'pass' }] } },
      },
      adapters: createStandardCoreAdapters({ actions: ['end'] }),
      defaultSource: { kind: 'operator', trust: 'trusted' },
    });
    const result = await runner.run({
      recipeDocument: {
        $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
        title: 'Owned recipe output',
        description: 'Retain one finished invocation',
        workflow: { entry: 'done', nodes: { done: { action: 'end', status: 'pass' } } },
      },
      artifactsDir: bucket,
      projectRoot: repo,
    });
    assert.equal(result.status, 'pass');
  } finally {
    if (previous === undefined) delete process.env.FARMSLOT_TASK_FILE;
    else process.env.FARMSLOT_TASK_FILE = previous;
  }
  const bytes = Buffer.from([137, 80, 78, 71, 0, 255, 17]);
  writeFileSync(path.join(bucket, 'evidence.png'), bytes);
  return { bucket, taskFile, bytes };
}

test('release archive retains and removes only its recipe call/run buckets', async (t) => {
  const f = fixture(t);
  const call = await recipeBucket(f.repo, 'finished-owner', 'calls', 'owned-call');
  const run = await recipeBucket(f.repo, 'finished-owner', 'runs', 'owned-run');
  const foreign = await recipeBucket(f.repo, 'parked-other-owner', 'calls', 'foreign-call');
  const unknown = path.join(f.repo, 'temp/recipe/calls/unknown');
  mkdirSync(unknown, { recursive: true });
  writeFileSync(path.join(unknown, 'notes.txt'), 'unknown ownership');
  writeFileSync(path.join(unknown, 'recipe-owner.json'), '{broken receipt');
  const options = {
    destination: f.destination,
    taskRelativeDir: 'fix/finished-owner',
    recipeOwnerRunId: 'finished-owner',
    beforeRemove: async () => {},
  };
  const receiptRoot = path.join(path.dirname(call.taskFile), 'artifacts/recipe-ownership');
  assert(existsSync(receiptRoot), 'canonical recipe invocation records ownership');
  const result = await archiveSlotScaffolding(f.vars, {}, options);
  assert.equal(
    existsSync(call.bucket),
    false,
    'finished call output does not leak to the next run',
  );
  assert.equal(
    existsSync(run.bucket),
    false,
    'finished recipe output does not leak to the next run',
  );
  for (const owned of [call, run]) {
    const retained = execFileSync('tar', [
      '-xOf',
      path.join(result.directory, 'scaffolding.tar'),
      path.posix.join(path.relative(f.repo, owned.bucket), 'evidence.png'),
    ]);
    assert.deepEqual(retained, owned.bytes, 'binary evidence is retained before removal');
  }
  assert.deepEqual(readFileSync(path.join(foreign.bucket, 'evidence.png')), foreign.bytes);
  assert.equal(readFileSync(path.join(unknown, 'notes.txt'), 'utf8'), 'unknown ownership');
});

test('release collects recipe buckets from a checkout whose .nvmrc names a missing Node', async (t) => {
  const f = fixture(t);
  const call = await recipeBucket(f.repo, 'finished-owner', 'calls', 'owned-call');
  writeFileSync(path.join(f.repo, '.nvmrc'), 'v24.13\n');
  // Slot commands resolve `node` through this directory first, as they do through asdf's shims.
  const shim = path.join(dfStub, 'node');
  const log = path.join(f.root, 'shim.log');
  writeFileSync(
    shim,
    `#!/bin/sh\necho "$PWD" >> '${log}'\necho "No version is set for command node: $(cat .nvmrc)" >&2\nexit 126\n`,
    { mode: 0o755 },
  );
  t.after(() => rmSync(shim, { force: true }));
  const result = await archiveSlotScaffolding(
    f.vars,
    {},
    {
      destination: f.destination,
      taskRelativeDir: 'fix/finished-owner',
      recipeOwnerRunId: 'finished-owner',
      beforeRemove: async () => {},
    },
  );
  assert.equal(existsSync(log), false, 'the checkout-resolved shim never runs');
  assert.equal(existsSync(call.bucket), false);
  assert.deepEqual(
    execFileSync('tar', [
      '-xOf',
      path.join(result.directory, 'scaffolding.tar'),
      path.posix.join(path.relative(f.repo, call.bucket), 'evidence.png'),
    ]),
    call.bytes,
  );
});

test('recipe cleanup keeps every source when the release fence changes', async (t) => {
  const f = fixture(t);
  const owned = await recipeBucket(f.repo, 'finished-owner', 'calls', 'owned-call');
  const options = {
    destination: f.destination,
    taskRelativeDir: 'fix/finished-owner',
    recipeOwnerRunId: 'finished-owner',
    beforeRemove: async () => {
      throw new Error('release owner changed');
    },
  };
  await assert.rejects(archiveSlotScaffolding(f.vars, {}, options), /release owner changed/);
  assert.deepEqual(readFileSync(path.join(owned.bucket, 'evidence.png')), owned.bytes);
  assert.equal(existsSync(owned.taskFile), true);
});

test('recipe cleanup preserves new evidence written after archive capture', async (t) => {
  const f = fixture(t);
  const owned = await recipeBucket(f.repo, 'finished-owner', 'calls', 'owned-call');
  let changed = false;
  const options = {
    destination: f.destination,
    taskRelativeDir: 'fix/finished-owner',
    recipeOwnerRunId: 'finished-owner',
    beforeRemove: async () => {
      if (!changed) {
        changed = true;
        writeFileSync(path.join(owned.bucket, 'evidence.png'), 'new evidence');
      }
    },
  };
  await assert.rejects(archiveSlotScaffolding(f.vars, {}, options), /recipe.*changed/i);
  assert.equal(readFileSync(path.join(owned.bucket, 'evidence.png'), 'utf8'), 'new evidence');
  assert.equal(existsSync(owned.taskFile), true);
});

test('recipe evidence stays on the slot when archive retention fails', async (t) => {
  const f = fixture(t);
  const owned = await recipeBucket(f.repo, 'finished-owner', 'calls', 'owned-call');
  writeFileSync(f.destination, 'archive unavailable');
  const options = {
    destination: f.destination,
    taskRelativeDir: 'fix/finished-owner',
    recipeOwnerRunId: 'finished-owner',
    beforeRemove: async () => {},
  };
  await assert.rejects(archiveSlotScaffolding(f.vars, {}, options), /ENOTDIR|not a directory/);
  assert.deepEqual(readFileSync(path.join(owned.bucket, 'evidence.png')), owned.bytes);
  assert.equal(existsSync(owned.taskFile), true);
});

for (const protectedKind of ['checkout', 'link'] as const) {
  test(`recipe cleanup preserves a bucket containing a ${protectedKind}`, async (t) => {
    const f = fixture(t);
    const owned = await recipeBucket(f.repo, 'finished-owner', 'calls', 'owned-call');
    if (protectedKind === 'checkout') mkdirSync(path.join(owned.bucket, '.git'));
    else {
      const target = path.join(f.root, 'outside-evidence');
      writeFileSync(target, 'protected external evidence');
      symlinkSync(target, path.join(owned.bucket, 'linked-evidence'));
    }
    const options = {
      destination: f.destination,
      taskRelativeDir: 'fix/finished-owner',
      recipeOwnerRunId: 'finished-owner',
      beforeRemove: async () => {},
    };
    await assert.rejects(archiveSlotScaffolding(f.vars, {}, options), /checkout or link/);
    assert.deepEqual(readFileSync(path.join(owned.bucket, 'evidence.png')), owned.bytes);
    assert.equal(existsSync(owned.taskFile), true);
  });
}

test('a task receipt cannot collect a replaced invocation at the same bucket path', async (t) => {
  const f = fixture(t);
  const owned = await recipeBucket(f.repo, 'finished-owner', 'calls', 'reused-path');
  const file = path.join(owned.bucket, 'recipe-invocation.json');
  const invocation = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...invocation, recipeRunId: 'another-invocation' }));
  await archiveSlotScaffolding(
    f.vars,
    {},
    {
      destination: f.destination,
      taskRelativeDir: 'fix/finished-owner',
      recipeOwnerRunId: 'finished-owner',
      beforeRemove: async () => undefined,
    },
  );
  assert.deepEqual(readFileSync(path.join(owned.bucket, 'evidence.png')), owned.bytes);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).recipeRunId, 'another-invocation');
});

test('overlapping task receipts preserve every source before collection', async (t) => {
  const f = fixture(t);
  const owned = await recipeBucket(f.repo, 'finished-owner', 'calls', 'owned-call');
  const other = path.join(f.repo, 'other-tasks/fix/finished-owner');
  const contract = builtinTerminalContract('dev');
  await writeTaskDir({
    taskDir: other,
    taskMarkdown: '# Second task alias\n',
    checklistMarkdown: null,
    terminalContract: contract,
    handoff: buildHandoffMetadata({
      attemptId: 'finished-owner',
      surface: 'farmslot',
      project: 'fixture',
      flow: 'dev',
      title: 'Overlapping identity',
      sourceKind: 'text',
      terminalContract: contract,
    }),
  });
  const invocation: unknown = JSON.parse(
    readFileSync(path.join(owned.bucket, 'recipe-invocation.json'), 'utf8'),
  );
  assert(isRecord(invocation) && typeof invocation.recipeRunId === 'string');
  await recordRecipeArtifactOwner(
    owned.bucket,
    invocation.recipeRunId,
    path.join(other, 'TASK.md'),
  );
  await assert.rejects(
    archiveSlotScaffolding(
      f.vars,
      { paths: { artifact_dir: 'other-tasks' } },
      {
        destination: f.destination,
        taskRelativeDir: 'fix/finished-owner',
        recipeOwnerRunId: 'finished-owner',
        beforeRemove: async () => undefined,
      },
    ),
    /Overlapping recipe artifact ownership/,
  );
  assert(existsSync(owned.taskFile));
  assert(existsSync(path.join(other, 'TASK.md')));
  assert.deepEqual(readFileSync(path.join(owned.bucket, 'evidence.png')), owned.bytes);
});

test('direct teardown retains recipe output while leaving task inputs and observations in place', async (t) => {
  const f = fixture(t);
  const owned = await recipeBucket(f.repo, 'finished-owner', 'calls', 'owned-call');
  const observations = path.join(f.repo, '.agent/.observability');
  mkdirSync(observations, { recursive: true });
  writeFileSync(path.join(observations, 'worker.jsonl'), 'retained observation');
  const external = path.join(runnerRuntimeDir(f.repo, '.agent'), '.observability');
  mkdirSync(external, { recursive: true });
  writeFileSync(path.join(external, 'worker.jsonl'), 'retained external observation');
  const result = await archiveSlotScaffolding(
    f.vars,
    {},
    {
      destination: f.destination,
      taskRelativeDir: 'fix/finished-owner',
      recipeOwnerRunId: 'finished-owner',
      recipeArtifactsOnly: true,
      beforeRemove: async () => undefined,
    },
  );
  assert.equal(existsSync(owned.bucket), false);
  assert.equal(
    readFileSync(path.join(external, 'worker.jsonl'), 'utf8'),
    'retained external observation',
  );
  assert(existsSync(owned.taskFile));
  assert.equal(
    readFileSync(path.join(observations, 'worker.jsonl'), 'utf8'),
    'retained observation',
  );
  const bytes = execFileSync('tar', [
    '-xOf',
    path.join(result.directory, 'scaffolding.tar'),
    path.posix.join(path.relative(f.repo, owned.bucket), 'evidence.png'),
  ]);
  assert.deepEqual(bytes, owned.bytes);
});
