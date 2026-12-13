import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';

import type { ProjectConfig, ProjectRecipeLibrary } from '@farmslot/protocol';
import { PreparedSourceWitness, withPreparedSourceWitness } from '@farmslot/recipe-runner';

import { CallTimingRecorder, withCallTimings } from '../src/harness/call-timings.js';
import { resolveProjectContext } from '../src/harness/context.js';

const roots: string[] = [];
const savedEnv = {
  FARMSLOT_RECIPE_CACHE_DIR: process.env.FARMSLOT_RECIPE_CACHE_DIR,
  LC_ALL: process.env.LC_ALL,
};

function root(): string {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'revision-floor-')));
  roots.push(directory);
  return directory;
}

function git(directory: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-C',
      directory,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { encoding: 'utf8' },
  ).trim();
}

function commit(directory: string, file: string): string {
  fs.writeFileSync(path.join(directory, file), file);
  git(directory, 'add', '.');
  git(directory, 'commit', '-qm', file);
  return git(directory, 'rev-parse', 'HEAD');
}

/** base <- descendant on main; diverged branches from base. HEAD stays on descendant. */
function history(): { repo: string; base: string; descendant: string; diverged: string } {
  const repo = root();
  git(repo, 'init', '-q', '-b', 'main');
  const base = commit(repo, 'base.md');
  git(repo, 'checkout', '-qb', 'side');
  const diverged = commit(repo, 'side.md');
  git(repo, 'checkout', '-q', 'main');
  const descendant = commit(repo, 'next.md');
  return { repo, base, descendant, diverged };
}

function project(library: Partial<ProjectRecipeLibrary>, env: NodeJS.ProcessEnv = {}) {
  const directory = root();
  fs.writeFileSync(path.join(directory, 'provider.mjs'), 'export function createProvider() {}');
  const config = {
    name: 'floor',
    repoUrl: '',
    paths: { runtimeDir: '.runtime', artifactDir: 'artifacts' },
    recipe: {
      adapter: 'headless',
      provider: { module: 'provider.mjs' },
      libraries: [{ name: 'team', owner: 'team', source: '', ...library }],
    },
  } as ProjectConfig;
  fs.writeFileSync(path.join(directory, 'project.json'), JSON.stringify(config));
  return { tokens: [], cwd: directory, projects: [{ config, root: directory }], load: { env } };
}

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const directory of roots.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

test('a descendant of the configured library revision passes and keeps its own head', async () => {
  const { repo, base, descendant } = history();
  const context = await resolveProjectContext(project({ source: repo, revision: base }));
  assert.equal(context.project?.libraries[0]?.identity?.head, descendant);
  assert.equal(context.project?.libraries[0]?.revision, base);
});

test('behind and diverged library heads are rejected', async () => {
  const { repo, base, descendant, diverged } = history();
  await assert.rejects(resolveProjectContext(project({ source: repo, revision: diverged })), {
    code: 'SOURCE_REVISION_MISMATCH',
    message: new RegExp(`${diverged} is not an ancestor of ${descendant}`),
  });
  git(repo, 'checkout', '-q', base);
  await assert.rejects(resolveProjectContext(project({ source: repo, revision: descendant })), {
    code: 'SOURCE_REVISION_MISMATCH',
  });
});

test('exactRevision and RECIPE_EXACT_REVISION=1 reject a descendant', async () => {
  const { repo, base } = history();
  await assert.rejects(
    resolveProjectContext(project({ source: repo, revision: base, exactRevision: true })),
    { code: 'SOURCE_REVISION_MISMATCH', message: /differs from/ },
  );
  await assert.rejects(
    resolveProjectContext(
      project({ source: repo, revision: base }, { RECIPE_EXACT_REVISION: '1' }),
    ),
    { code: 'SOURCE_REVISION_MISMATCH', message: /differs from/ },
  );
});

test('unversioned sources and exported trees without history are rejected', async () => {
  const { base, descendant } = history();
  const exported = root();
  fs.writeFileSync(path.join(exported, 'base.md'), 'base.md');
  await assert.rejects(resolveProjectContext(project({ source: exported, revision: base })), {
    code: 'SOURCE_REVISION_MISMATCH',
    message: /an unversioned source/,
  });
  const locked = (commit: string) => ({
    ...project({ source: { sourceId: 'library', entry: '.' }, revision: base }),
    resolveSourceBinding: () => ({ root: exported, commit, lockDigest: 'b'.repeat(64) }),
  });
  await assert.rejects(resolveProjectContext(locked(descendant)), {
    code: 'SOURCE_REVISION_MISMATCH',
    message: /Could not verify .* is an ancestor of .*not a git repository/,
  });
  const exact = await resolveProjectContext(locked(base));
  assert.equal(exact.project?.libraries[0]?.identity?.head, base);
});

test("a floor missing from the source history fails with Git's cause", async () => {
  process.env.LC_ALL = 'C';
  const { repo, base, descendant } = history();
  await assert.rejects(resolveProjectContext(project({ source: repo, revision: 'f'.repeat(40) })), {
    code: 'SOURCE_REVISION_MISMATCH',
    message: /Could not verify .*Not a valid commit name/,
  });
  const shallow = path.join(root(), 'shallow');
  execFileSync('git', ['clone', '-q', '--depth', '1', `file://${repo}`, shallow]);
  const error = await resolveProjectContext(project({ source: shallow, revision: base })).then(
    () => assert.fail('a shallow source cannot prove its floor'),
    (failure: Error & { code?: string; userAction?: string }) => failure,
  );
  assert.equal(error.code, 'SOURCE_REVISION_MISMATCH');
  assert.match(
    error.message,
    new RegExp(`Could not verify .*${base} is an ancestor of ${descendant}`),
  );
  assert.match(error.userAction ?? '', /fetch the configured revision/);
});

test('a shallow boundary between two present commits is not reported as divergence', async () => {
  const { repo, base, descendant } = history();
  const shallow = path.join(root(), 'shallow');
  execFileSync('git', ['clone', '-q', '--depth', '1', `file://${repo}`, shallow]);
  git(repo, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  git(shallow, 'fetch', '-q', '--depth', '1', 'origin', base);
  git(shallow, 'cat-file', '-e', `${base}^{commit}`);
  assert.equal(git(shallow, 'rev-parse', 'HEAD'), descendant);
  const error = await resolveProjectContext(project({ source: shallow, revision: base })).then(
    () => assert.fail('shallow history cannot prove the floor'),
    (failure: Error & { code?: string; userAction?: string }) => failure,
  );
  assert.equal(error.code, 'SOURCE_REVISION_MISMATCH');
  assert.match(
    error.message,
    new RegExp(`Shallow history could not establish .*${base} is an ancestor of ${descendant}`),
  );
  assert.match(error.userAction ?? '', /deepen or unshallow/);
});

test('a floor that is not a commit id is refused before Git runs', async () => {
  const { repo } = history();
  for (const revision of ['main', '-h', 'ABCDEF1'])
    await assert.rejects(resolveProjectContext(project({ source: repo, revision })), {
      code: 'SOURCE_REVISION_MISMATCH',
      message: /is not a commit id/,
    });
});

test('RECIPE_EXACT_REVISION=1 in the selected pool env rejects a descendant', async () => {
  const { repo, base } = history();
  const options = project({ source: repo, revision: base });
  const pool = root();
  fs.writeFileSync(
    path.join(pool, 'local.json'),
    JSON.stringify({
      host: 'localhost',
      project: 'floor',
      env: { RECIPE_EXACT_REVISION: '1' },
      slots: [{ id: 'one', repo: options.cwd }],
    }),
  );
  await assert.rejects(resolveProjectContext({ ...options, slotPoolDir: pool }), {
    code: 'SOURCE_REVISION_MISMATCH',
    message: /differs from/,
  });
});

test('a verified floor costs one cold Git start and none on a warm resolution', async () => {
  const { repo, base, descendant } = history();
  const resolve = async (options: ReturnType<typeof project>) => {
    const recorder = new CallTimingRecorder();
    await withCallTimings(recorder, () =>
      withPreparedSourceWitness(() => resolveProjectContext(options), new PreparedSourceWitness()),
    );
    return recorder.snapshot();
  };
  const checkout = (revision: string) => {
    const options = project({ source: repo, revision });
    // A real checkout whose outputs are ignored, as the witness requires before it reuses anything.
    fs.writeFileSync(path.join(options.cwd, '.gitignore'), '.runtime\nartifacts\ntemp\n');
    git(options.cwd, 'init', '-q');
    commit(options.cwd, 'README.md');
    return options;
  };
  process.env.FARMSLOT_RECIPE_CACHE_DIR = root();
  const pinned = await resolve(checkout(descendant));
  process.env.FARMSLOT_RECIPE_CACHE_DIR = root();
  const floor = checkout(base);
  const cold = await resolve(floor);
  assert.equal(
    cold.work.git - pinned.work.git,
    1,
    'the cold ancestry check is one counted Git read',
  );
  const warm = await resolve(floor);
  assert.deepEqual({ git: warm.work.git, processes: warm.processes }, { git: 0, processes: 0 });
});

test('a descendant of the configured provider revision passes unless exact', async () => {
  const { repo, base, descendant } = history();
  fs.writeFileSync(path.join(repo, 'provider.mjs'), 'export function createProvider() {}');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'provider');
  const head = git(repo, 'rev-parse', 'HEAD');
  const options = project({ source: repo, revision: descendant });
  const provider = { module: path.join(repo, 'provider.mjs'), revision: base };
  options.projects[0]!.config.recipe!.provider = provider;
  const context = await resolveProjectContext(options);
  assert.equal(context.project?.provider.identity.head, head);
  options.projects[0]!.config.recipe!.provider = { ...provider, exactRevision: true };
  await assert.rejects(resolveProjectContext(options), { code: 'SOURCE_REVISION_MISMATCH' });
});
