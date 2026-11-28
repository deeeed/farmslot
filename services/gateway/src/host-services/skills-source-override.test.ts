import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { resolveConfiguredExecutionTemplateSources } from '@farmslot/agent-runtime';

import { withRunPrepareContext } from '../methods/slot/prepare-run-context.js';
import { buildTemplateProvenance } from '../tasks/writer.js';

import {
  resolveSkillsSourceOverride,
  skillsOverrideEnv,
  toPortableSkillsSourceOverride,
} from './skills-source-override.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 15_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createTempSkillsRepo(dir: string): { mainSha: string; loop2Sha: string } {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@farmslot.local');
  git(dir, 'config', 'user.name', 'Farmslot Test');
  git(dir, 'config', 'commit.gpgsign', 'false');

  const tplPath = path.join(dir, 'templates/dev/override.md');
  mkdirSync(path.dirname(tplPath), { recursive: true });
  writeFileSync(tplPath, '# Loop 1 Template\n\n- [ ] Step 1\n', 'utf8');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'loop 1');
  const mainSha = git(dir, 'rev-parse', 'HEAD');

  git(dir, 'checkout', '-q', '-b', 'eval/loop-2');
  writeFileSync(tplPath, '# Loop 2 Template\n\n- [ ] Step 1\n- [ ] Step 2\n', 'utf8');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'loop 2');
  const loop2Sha = git(dir, 'rev-parse', 'HEAD');

  git(dir, 'checkout', '-q', 'main');
  return { mainSha, loop2Sha };
}

test('path-mode override resolves clean and dirty digests without mutating the checkout', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'farmslot-skills-path-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repo = path.join(root, 'skills-local');
  const { mainSha } = createTempSkillsRepo(repo);

  const clean = await resolveSkillsSourceOverride({ path: repo });
  assert.equal(clean.mode, 'path');
  assert.equal(clean.resolvedPath, realpathSync(repo));
  assert.equal(clean.resolvedSha, mainSha);
  assert.equal(clean.dirty, false);
  assert.match(clean.digest, /^[0-9a-f]{64}$/);

  // Explicit matching ref succeeds without mutating checkout
  const matched = await resolveSkillsSourceOverride({ path: repo, ref: 'main' });
  assert.equal(matched.requestedRef, 'main');
  assert.equal(matched.resolvedSha, mainSha);
  assert.equal(matched.digest, clean.digest);

  // Mismatched ref fails closed (read-only path is never checked out)
  await assert.rejects(
    () => resolveSkillsSourceOverride({ path: repo, ref: 'eval/loop-2' }),
    /read-only path overrides are never checked out or mutated/,
  );
  assert.equal(git(repo, 'rev-parse', 'HEAD'), mainSha);

  // Uncommitted local edit marks dirty=true and changes digest
  writeFileSync(
    path.join(repo, 'templates/dev/override.md'),
    '# Dirty Loop Template\n\n- [ ] Step 1\n',
    'utf8',
  );
  const dirty = await resolveSkillsSourceOverride({ path: repo });
  assert.equal(dirty.dirty, true);
  assert.equal(dirty.resolvedSha, mainSha);
  assert.notEqual(dirty.digest, clean.digest);
});

test('ref-mode override materializes an isolated read-only snapshot without mutating shared METAMASK_SKILLS_DIR', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'farmslot-skills-ref-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const sharedBase = path.join(root, 'shared-metamask-skills');
  const cacheRoot = path.join(root, 'cache');
  const { mainSha, loop2Sha } = createTempSkillsRepo(sharedBase);

  const resolved = await resolveSkillsSourceOverride(
    { ref: 'eval/loop-2' },
    { baseSkillsDir: sharedBase, cacheRoot },
  );
  assert.equal(resolved.mode, 'ref');
  assert.equal(resolved.requestedRef, 'eval/loop-2');
  assert.equal(resolved.resolvedSha, loop2Sha);
  assert.equal(resolved.dirty, false);
  assert.notEqual(resolved.resolvedPath, realpathSync(sharedBase));
  assert.equal(git(resolved.resolvedPath, 'rev-parse', 'HEAD'), loop2Sha);

  // Shared base checkout stayed on main with clean status!
  assert.equal(git(sharedBase, 'rev-parse', 'HEAD'), mainSha);
  assert.equal(git(sharedBase, 'status', '--porcelain'), '');

  // Second call for the same ref reuses the cached immutable snapshot
  const reused = await resolveSkillsSourceOverride(
    { ref: 'eval/loop-2' },
    { baseSkillsDir: sharedBase, cacheRoot },
  );
  assert.equal(reused.resolvedPath, resolved.resolvedPath);
  assert.equal(reused.digest, resolved.digest);

  // Execution-template catalog resolves from the isolated override via env without touching process.env
  const env = skillsOverrideEnv(resolved);
  assert.equal(env.METAMASK_SKILLS_DIR, resolved.resolvedPath);
  assert.equal(env.FARMSLOT_SKILLS_SOURCE_OVERRIDE, resolved.resolvedPath);
  assert.equal(env.FARMSLOT_SKILLS_REF, 'eval/loop-2');

  const sources = resolveConfiguredExecutionTemplateSources(
    {
      sources: [
        {
          id: 'metamask-skills',
          kind: 'workspace',
          root: { env: 'METAMASK_SKILLS_DIR' },
          subpath: 'templates',
        },
      ],
    },
    { projectPackRoot: root, env },
  );
  assert.equal(sources.unavailable.length, 0);
  assert.equal(sources.sources.length, 1);
  assert.equal(sources.sources[0].sourceRevision, loop2Sha);
  assert.equal(sources.sources[0].sourceDirty, false);

  // Template provenance records portable skillsSourceOverride (no raw resolvedPath)
  const provenance = await buildTemplateProvenance({
    flowType: 'dev',
    project: 'farmslot-farm',
    templatePath: path.join(resolved.resolvedPath, 'templates/dev/override.md'),
    templateName: 'override.md',
    templateContent: '# Loop 2 Template\n',
    skillsSourceOverride: toPortableSkillsSourceOverride(resolved),
    source: 'external',
    projectRepoPath: resolved.resolvedPath,
  });
  assert.deepEqual(provenance.skillsSourceOverride, {
    mode: 'ref',
    requestedRef: 'eval/loop-2',
    resolvedSha: loop2Sha,
    dirty: false,
    digest: resolved.digest,
  });
  assert.match(provenance.contentHash, /^[0-9a-f]{64}$/);
});

test('fail-closed validation rejects unsafe paths, non-git dirs, missing dirs, and unknown refs', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'farmslot-skills-bad-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const notGitDir = path.join(root, 'plain-dir');
  mkdirSync(notGitDir, { recursive: true });

  await assert.rejects(
    () => resolveSkillsSourceOverride({ path: '/tmp/evil;id' }),
    /Invalid skillsSourceOverride path/,
  );
  await assert.rejects(
    () => resolveSkillsSourceOverride({ path: '../escape' }),
    /Invalid skillsSourceOverride path/,
  );
  await assert.rejects(
    () => resolveSkillsSourceOverride({ path: path.join(root, 'missing-dir') }),
    /does not exist/,
  );
  await assert.rejects(
    () => resolveSkillsSourceOverride({ path: notGitDir }),
    /not a valid git checkout/,
  );
  await assert.rejects(
    () => resolveSkillsSourceOverride({ ref: '--upload-pack=evil' }),
    /Invalid skillsRef/,
  );

  const baseRepo = path.join(root, 'base-repo');
  createTempSkillsRepo(baseRepo);
  await assert.rejects(
    () =>
      resolveSkillsSourceOverride(
        { ref: 'nonexistent/ref' },
        { baseSkillsDir: baseRepo, cacheRoot: path.join(root, 'cache') },
      ),
    /could not be resolved/,
  );
});

test('withRunPrepareContext propagates run skillsSourceOverride and leaves default runs untouched', () => {
  assert.deepEqual(skillsOverrideEnv(undefined), {});

  const defaultParams = withRunPrepareContext(
    { slotId: 'slot-1' },
    { flowType: 'dev', domain: undefined, app: undefined, skillsSourceOverride: undefined },
  );
  assert.equal(defaultParams.skillsSourceOverride, undefined);

  const overrideParams = withRunPrepareContext(
    { slotId: 'slot-1' },
    {
      flowType: 'dev',
      domain: undefined,
      app: undefined,
      skillsSourceOverride: {
        mode: 'ref',
        requestedRef: 'eval/loop-2',
        resolvedPath: '/tmp/snapshot-loop-2',
        resolvedSha: 'a'.repeat(40),
        dirty: false,
        digest: 'b'.repeat(64),
      },
    },
  );
  assert.deepEqual(overrideParams.skillsSourceOverride, {
    path: '/tmp/snapshot-loop-2',
    ref: 'eval/loop-2',
  });
});
