import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';

import type { ProjectConfig, ProjectRecipeLibrary } from '@farmslot/protocol';

import { resolveProjectContext } from '../src/harness/context.js';

const roots: string[] = [];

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
  const locked = project({ source: { sourceId: 'library', entry: '.' }, revision: base });
  await assert.rejects(
    resolveProjectContext({
      ...locked,
      resolveSourceBinding: () => ({
        root: exported,
        commit: descendant,
        lockDigest: 'b'.repeat(64),
      }),
    }),
    { code: 'SOURCE_REVISION_MISMATCH', message: /is not an ancestor of/ },
  );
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
