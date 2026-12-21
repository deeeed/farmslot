import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  EXECUTION_TEMPLATE_CATALOG_DIR,
  EXECUTION_TEMPLATE_CATALOG_FILE,
  resolveConfiguredExecutionTemplateSources,
} from '@farmslot/agent-runtime';

import type { ProjectVars } from '../core/config.js';
import { withRunPrepareContext } from '../methods/slot/prepare-run-context.js';
import { resolveConfiguredExecutionTemplateForRunSlot } from '../tasks/execution-template-catalog.js';
import { buildTemplateProvenance } from '../tasks/writer.js';

import { eligibleLocalSkillsDirs } from './skills-override-placement.js';
import {
  assertSkillsOverrideDisjointFromSlotRepo,
  removeProtectedSkillsSnapshot,
  resolveSkillsSourceOverride,
  skillsOverrideEnv,
  skillsTreeDigestCounts,
  toPortableSkillsSourceOverride,
  verifyResolvedSkillsSourceOverride,
} from './skills-source-override.js';

function makeProjectVars(input: {
  projectName: string;
  projectRoot: string;
  projectJson: ProjectVars['projectJson'];
  sourceContext?: ProjectVars['sourceContext'];
}): ProjectVars {
  return {
    projectName: input.projectName,
    projectConfig: path.join(input.projectRoot, 'project.json'),
    projectFixturesDir: path.join(input.projectRoot, 'fixtures'),
    projectTemplatesDir: path.join(input.projectRoot, 'templates/worker'),
    projectJson: input.projectJson,
    runtimeDir: '.agent',
    artifactDir: '.agent/tasks',
    ...(input.sourceContext ? { sourceContext: input.sourceContext } : {}),
  };
}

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
  // Background auto-maintenance repacks loose objects mid `git clone --local` of this repo.
  git(dir, 'config', 'maintenance.auto', 'false');
  git(dir, 'config', 'gc.auto', '0');

  const tplPath = path.join(dir, 'templates/dev/override.md');
  mkdirSync(path.dirname(tplPath), { recursive: true });
  mkdirSync(path.join(dir, 'skills'), { recursive: true });
  writeFileSync(
    tplPath,
    '---\nid: dev/skills-override\ntitle: Loop 1 Template\nflow: dev\nplatforms:\n  - cli\n---\n# Loop 1 Template\n\n- [ ] Step 1\n',
    'utf8',
  );
  writeFileSync(path.join(dir, 'skills/asset.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff]));
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'loop 1');
  const mainSha = git(dir, 'rev-parse', 'HEAD');

  git(dir, 'checkout', '-q', '-b', 'eval/loop-2');
  writeFileSync(
    tplPath,
    '---\nid: dev/skills-override\ntitle: Loop 2 Template\nflow: dev\nplatforms:\n  - cli\n---\n# Loop 2 Template\n\n- [ ] Step 1\n- [ ] Step 2\n',
    'utf8',
  );
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'loop 2');
  const loop2Sha = git(dir, 'rev-parse', 'HEAD');

  git(dir, 'checkout', '-q', 'main');
  return { mainSha, loop2Sha };
}

test('path-mode override freezes verified bytes in read-only snapshot, binds tracked/untracked/binary bytes, and detects snapshot drift fail-closed', async (t) => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'farmslot-skills-path-')));
  const cacheRoot = path.join(root, 'cache');
  t.after(async () => {
    await removeProtectedSkillsSnapshot(root);
  });

  const repo = path.join(root, 'skills-local');
  const { mainSha } = createTempSkillsRepo(repo);

  const clean = await resolveSkillsSourceOverride({ path: repo }, { cacheRoot });
  assert.equal(clean.mode, 'path');
  assert.notEqual(clean.resolvedPath, realpathSync(repo));
  assert.ok(clean.resolvedPath.startsWith(path.join(cacheRoot, 'skills-overrides', 'path-')));
  assert.equal(clean.resolvedSha, mainSha);
  assert.equal(clean.dirty, false);
  assert.match(clean.digest, /^[0-9a-f]{64}$/);

  // Explicit matching ref succeeds without mutating checkout and reuses frozen snapshot
  const matched = await resolveSkillsSourceOverride({ path: repo, ref: 'main' }, { cacheRoot });
  assert.equal(matched.requestedRef, 'main');
  assert.equal(matched.resolvedSha, mainSha);
  assert.equal(matched.digest, clean.digest);
  assert.equal(matched.resolvedPath, clean.resolvedPath);

  // Mismatched ref fails closed (read-only path is never checked out)
  await assert.rejects(
    () => resolveSkillsSourceOverride({ path: repo, ref: 'eval/loop-2' }, { cacheRoot }),
    /read-only path overrides are never checked out or mutated/,
  );
  assert.equal(git(repo, 'rev-parse', 'HEAD'), mainSha);

  // Verification passes while frozen snapshot bytes match
  const verifiedClean = await verifyResolvedSkillsSourceOverride(clean);
  assert.equal(verifiedClean.digest, clean.digest);

  // Untracked file edit in the mutable checkout produces a new digest without affecting the already-frozen snapshot
  const untrackedFile = path.join(repo, 'skills/untracked-rule.md');
  writeFileSync(untrackedFile, 'v1 content\n', 'utf8');
  const verifiedAfterSourceMutation = await verifyResolvedSkillsSourceOverride(clean);
  assert.equal(verifiedAfterSourceMutation.digest, clean.digest);
  assert.equal(existsSync(path.join(clean.resolvedPath, 'skills/untracked-rule.md')), false);

  const untrackedV1 = await resolveSkillsSourceOverride({ path: repo }, { cacheRoot });
  assert.equal(untrackedV1.dirty, true);
  assert.notEqual(untrackedV1.digest, clean.digest);
  assert.equal(
    readFileSync(path.join(untrackedV1.resolvedPath, 'skills/untracked-rule.md'), 'utf8'),
    'v1 content\n',
  );

  // Post-verification mutation to the original mutable checkout does NOT alter bytes in untrackedV1's frozen snapshot
  writeFileSync(untrackedFile, 'v2 mutated content\n', 'utf8');
  assert.equal(
    readFileSync(path.join(untrackedV1.resolvedPath, 'skills/untracked-rule.md'), 'utf8'),
    'v1 content\n',
  );
  assert.equal((await verifyResolvedSkillsSourceOverride(untrackedV1)).digest, untrackedV1.digest);

  const untrackedV2 = await resolveSkillsSourceOverride({ path: repo }, { cacheRoot });
  assert.notEqual(untrackedV2.digest, untrackedV1.digest);

  // Binary file edit changes digest too
  writeFileSync(path.join(repo, 'skills/asset.bin'), Buffer.from([0x00, 0x01, 0x02, 0xee]));
  const binaryV1 = await resolveSkillsSourceOverride({ path: repo }, { cacheRoot });
  assert.notEqual(binaryV1.digest, untrackedV2.digest);

  writeFileSync(path.join(repo, 'skills/asset.bin'), Buffer.from([0x00, 0x01, 0x02, 0xdd]));
  const binaryV2 = await resolveSkillsSourceOverride({ path: repo }, { cacheRoot });
  assert.notEqual(binaryV2.digest, binaryV1.digest);

  // Tampering directly with the frozen snapshot itself triggers fail-closed drift refusal
  const frozenSkillsDir = path.join(binaryV1.resolvedPath, 'skills');
  chmodSync(binaryV1.resolvedPath, 0o755);
  chmodSync(frozenSkillsDir, 0o755);
  chmodSync(path.join(frozenSkillsDir, 'asset.bin'), 0o644);
  writeFileSync(path.join(frozenSkillsDir, 'asset.bin'), Buffer.from([0xde, 0xad, 0xbe, 0xef]));
  await assert.rejects(
    () => verifyResolvedSkillsSourceOverride(binaryV1),
    /Skills source override drifted/,
  );
});

test('ref-mode override materializes isolated snapshot, verifies detached SHA without symbolic ref lookup, and drives shared catalog', async (t) => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'farmslot-skills-ref-')));
  t.after(async () => {
    await removeProtectedSkillsSnapshot(root);
  });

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

  // Shared base checkout stayed on main with clean status
  assert.equal(git(sharedBase, 'rev-parse', 'HEAD'), mainSha);
  assert.equal(git(sharedBase, 'status', '--porcelain'), '');

  // Detached snapshot verifies cleanly without trying to resolve symbolic branch `eval/loop-2` inside the clone
  const verifiedRef = await verifyResolvedSkillsSourceOverride(resolved);
  assert.equal(verifiedRef.resolvedSha, loop2Sha);
  assert.equal(verifiedRef.requestedRef, 'eval/loop-2');
  assert.equal(verifiedRef.digest, resolved.digest);

  // Second call for the same ref reuses the cached immutable snapshot
  const reused = await resolveSkillsSourceOverride(
    { ref: 'eval/loop-2' },
    { baseSkillsDir: sharedBase, cacheRoot },
  );
  assert.equal(reused.resolvedPath, resolved.resolvedPath);
  assert.equal(reused.digest, resolved.digest);

  // Execution-template catalog resolves control (default) vs treatment (override) via the one shared helper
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

  const projectRoot = path.join(root, 'project-pack');
  mkdirSync(path.join(projectRoot, 'templates/worker'), { recursive: true });
  const prevSkillsEnv = process.env.METAMASK_SKILLS_DIR;
  process.env.METAMASK_SKILLS_DIR = sharedBase;
  t.after(() => {
    if (prevSkillsEnv === undefined) delete process.env.METAMASK_SKILLS_DIR;
    else process.env.METAMASK_SKILLS_DIR = prevSkillsEnv;
  });
  const projectVars = makeProjectVars({
    projectName: 'eval-test',
    projectRoot,
    projectJson: {
      execution_templates: {
        sources: [
          {
            id: 'metamask-skills',
            kind: 'workspace',
            root: { env: 'METAMASK_SKILLS_DIR' },
            subpath: 'templates',
          },
        ],
      },
    },
  });

  const controlSelected = await resolveConfiguredExecutionTemplateForRunSlot(
    projectVars,
    { platform: 'cli' },
    { flowType: 'dev', mode: 'autonomous', executionTemplateId: 'dev/skills-override' },
  );
  const treatmentSelected = await resolveConfiguredExecutionTemplateForRunSlot(
    projectVars,
    { platform: 'cli' },
    {
      flowType: 'dev',
      mode: 'autonomous',
      executionTemplateId: 'dev/skills-override',
      skillsSourceOverride: resolved,
    },
  );
  assert.match(controlSelected.markdown, /Loop 1 Template/);
  assert.equal(controlSelected.reference.skillsSourceOverride, undefined);
  assert.match(treatmentSelected.markdown, /Loop 2 Template/);
  assert.notEqual(treatmentSelected.reference.sha256, controlSelected.reference.sha256);
  assert.deepEqual(
    treatmentSelected.reference.skillsSourceOverride,
    toPortableSkillsSourceOverride(resolved),
  );

  // Template provenance records portable skillsSourceOverride (no raw resolvedPath)
  const provenance = await buildTemplateProvenance({
    flowType: 'dev',
    project: 'farmslot-farm',
    templatePath: path.join(resolved.resolvedPath, 'templates/dev/override.md'),
    templateName: 'override.md',
    templateContent: treatmentSelected.markdown,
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

  // Warm ref snapshot mutation via .gitignore-ignored file (git status stays clean!) must fail closed
  const ignoredBase = path.join(root, 'ignored-ref-base');
  createTempSkillsRepo(ignoredBase);
  writeFileSync(path.join(ignoredBase, '.gitignore'), 'skills/cache-ignored.txt\n', 'utf8');
  git(ignoredBase, 'add', '.gitignore');
  git(ignoredBase, 'commit', '-q', '-m', 'ignore local cache file');
  const ignoredRefCache = path.join(root, 'ignored-ref-cache');
  const warmRef = await resolveSkillsSourceOverride(
    { ref: 'HEAD' },
    { baseSkillsDir: ignoredBase, cacheRoot: ignoredRefCache },
  );
  // Restore write bits on the protected snapshot and inject a .gitignore-ignored file
  chmodSync(warmRef.resolvedPath, 0o755);
  chmodSync(path.join(warmRef.resolvedPath, 'skills'), 0o755);
  writeFileSync(path.join(warmRef.resolvedPath, 'skills/cache-ignored.txt'), 'injected\n', 'utf8');
  assert.equal(git(warmRef.resolvedPath, 'status', '--porcelain'), '');
  await assert.rejects(
    () => verifyResolvedSkillsSourceOverride(warmRef),
    /Skills source override drifted/,
  );
  await assert.rejects(
    () =>
      resolveSkillsSourceOverride(
        { ref: 'HEAD' },
        { baseSkillsDir: ignoredBase, cacheRoot: ignoredRefCache },
      ),
    /is stale or mutated.*content digest mismatch/,
  );
});

test('fail-closed validation rejects unsafe paths, git subdirectories, non-skills repos, and stale/unreadable caches', async (t) => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'farmslot-skills-bad-')));
  t.after(async () => {
    await removeProtectedSkillsSnapshot(root);
  });

  const notGitDir = path.join(root, 'plain-dir');
  mkdirSync(notGitDir, { recursive: true });

  await assert.rejects(
    () => resolveSkillsSourceOverride({ path: '/tmp/evil;id' }),
    /Invalid skillsSourceOverride path/,
  );
  await assert.rejects(
    () => resolveSkillsSourceOverride({ path: '/etc/passwd' }),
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

  // Subdirectory of a git repo must be rejected (never accept arbitrary Git ancestor)
  const validRepo = path.join(root, 'valid-skills');
  const { loop2Sha } = createTempSkillsRepo(validRepo);
  await assert.rejects(
    () => resolveSkillsSourceOverride({ path: path.join(validRepo, 'templates') }),
    /must be a git checkout or worktree root/,
  );

  // Unrelated git repo without a recognized Skills source boundary must be rejected
  const unrelatedRepo = path.join(root, 'unrelated-repo');
  mkdirSync(unrelatedRepo, { recursive: true });
  git(unrelatedRepo, 'init', '-q', '-b', 'main');
  git(unrelatedRepo, 'config', 'user.email', 'test@farmslot.local');
  git(unrelatedRepo, 'config', 'user.name', 'Farmslot Test');
  git(unrelatedRepo, 'config', 'commit.gpgsign', 'false');
  writeFileSync(path.join(unrelatedRepo, 'README.md'), 'not a skills repo\n', 'utf8');
  git(unrelatedRepo, 'add', '.');
  git(unrelatedRepo, 'commit', '-q', '-m', 'init');
  await assert.rejects(
    () => resolveSkillsSourceOverride({ path: unrelatedRepo }),
    /recognized Skills source boundary/,
  );

  // Domain-structured Skills repo exposing real domains/*/skills directories is accepted (path + ref)
  const domainSkillsRepo = path.join(root, 'domain-skills');
  mkdirSync(path.join(domainSkillsRepo, 'domains', 'agentic', 'skills', 'recipe-cook'), {
    recursive: true,
  });
  git(domainSkillsRepo, 'init', '-q', '-b', 'main');
  git(domainSkillsRepo, 'config', 'user.email', 'test@farmslot.local');
  git(domainSkillsRepo, 'config', 'user.name', 'Farmslot Test');
  git(domainSkillsRepo, 'config', 'commit.gpgsign', 'false');
  writeFileSync(
    path.join(domainSkillsRepo, 'domains', 'agentic', 'skills', 'recipe-cook', 'SKILL.md'),
    '# recipe-cook\n',
    'utf8',
  );
  git(domainSkillsRepo, 'add', '.');
  git(domainSkillsRepo, 'commit', '-q', '-m', 'init');
  const domainCache = path.join(root, 'domain-cache');
  const byPath = await resolveSkillsSourceOverride(
    { path: domainSkillsRepo },
    { cacheRoot: domainCache },
  );
  assert.equal(byPath.mode, 'path');
  await removeProtectedSkillsSnapshot(byPath.resolvedPath);
  const byRef = await resolveSkillsSourceOverride(
    { ref: 'main' },
    { baseSkillsDir: domainSkillsRepo, cacheRoot: domainCache },
  );
  assert.equal(byRef.mode, 'ref');
  await removeProtectedSkillsSnapshot(byRef.resolvedPath);

  // domains/ without any skills subdirectory must still be rejected
  const nonSkillsDomainRepo = path.join(root, 'non-skills-domains');
  mkdirSync(path.join(nonSkillsDomainRepo, 'domains', 'auth'), { recursive: true });
  git(nonSkillsDomainRepo, 'init', '-q', '-b', 'main');
  git(nonSkillsDomainRepo, 'config', 'user.email', 'test@farmslot.local');
  git(nonSkillsDomainRepo, 'config', 'user.name', 'Farmslot Test');
  git(nonSkillsDomainRepo, 'config', 'commit.gpgsign', 'false');
  writeFileSync(
    path.join(nonSkillsDomainRepo, 'domains', 'auth', 'index.ts'),
    'export {};\n',
    'utf8',
  );
  git(nonSkillsDomainRepo, 'add', '.');
  git(nonSkillsDomainRepo, 'commit', '-q', '-m', 'init');
  await assert.rejects(
    () => resolveSkillsSourceOverride({ path: nonSkillsDomainRepo }, { cacheRoot: domainCache }),
    /recognized Skills source boundary/,
  );

  // Symlinked domains/ or domains/*/skills must be rejected
  const targetSkillsDir = path.join(root, 'symlink-target-skills');
  mkdirSync(targetSkillsDir, { recursive: true });
  writeFileSync(path.join(targetSkillsDir, 'SKILL.md'), '# target\n', 'utf8');

  const symlinkDomainsRepo = path.join(root, 'symlink-domains');
  mkdirSync(symlinkDomainsRepo, { recursive: true });
  git(symlinkDomainsRepo, 'init', '-q', '-b', 'main');
  git(symlinkDomainsRepo, 'config', 'user.email', 'test@farmslot.local');
  git(symlinkDomainsRepo, 'config', 'user.name', 'Farmslot Test');
  git(symlinkDomainsRepo, 'config', 'commit.gpgsign', 'false');
  symlinkSync(targetSkillsDir, path.join(symlinkDomainsRepo, 'domains'));
  git(symlinkDomainsRepo, 'add', '.');
  git(symlinkDomainsRepo, 'commit', '-q', '-m', 'init');
  await assert.rejects(
    () => resolveSkillsSourceOverride({ path: symlinkDomainsRepo }, { cacheRoot: domainCache }),
    /recognized Skills source boundary/,
  );

  const symlinkSkillsRepo = path.join(root, 'symlink-domain-skills');
  mkdirSync(path.join(symlinkSkillsRepo, 'domains', 'agentic'), { recursive: true });
  git(symlinkSkillsRepo, 'init', '-q', '-b', 'main');
  git(symlinkSkillsRepo, 'config', 'user.email', 'test@farmslot.local');
  git(symlinkSkillsRepo, 'config', 'user.name', 'Farmslot Test');
  git(symlinkSkillsRepo, 'config', 'commit.gpgsign', 'false');
  symlinkSync(targetSkillsDir, path.join(symlinkSkillsRepo, 'domains', 'agentic', 'skills'));
  git(symlinkSkillsRepo, 'add', '.');
  git(symlinkSkillsRepo, 'commit', '-q', '-m', 'init');
  await assert.rejects(
    () => resolveSkillsSourceOverride({ path: symlinkSkillsRepo }, { cacheRoot: domainCache }),
    /recognized Skills source boundary/,
  );

  // Symlinked top-level legacy boundary marker (`skills`) must be rejected
  const symlinkTopSkillsRepo = path.join(root, 'symlink-top-skills');
  mkdirSync(symlinkTopSkillsRepo, { recursive: true });
  git(symlinkTopSkillsRepo, 'init', '-q', '-b', 'main');
  git(symlinkTopSkillsRepo, 'config', 'user.email', 'test@farmslot.local');
  git(symlinkTopSkillsRepo, 'config', 'user.name', 'Farmslot Test');
  git(symlinkTopSkillsRepo, 'config', 'commit.gpgsign', 'false');
  symlinkSync(targetSkillsDir, path.join(symlinkTopSkillsRepo, 'skills'));
  git(symlinkTopSkillsRepo, 'add', '.');
  git(symlinkTopSkillsRepo, 'commit', '-q', '-m', 'init');
  await assert.rejects(
    () => resolveSkillsSourceOverride({ path: symlinkTopSkillsRepo }, { cacheRoot: domainCache }),
    /recognized Skills source boundary/,
  );

  // Cached ref snapshot whose only boundary marker is a regular file named `skills` fails closed
  const legacyFileBoundaryRepo = path.join(root, 'legacy-file-boundary');
  mkdirSync(legacyFileBoundaryRepo, { recursive: true });
  git(legacyFileBoundaryRepo, 'init', '-q', '-b', 'main');
  git(legacyFileBoundaryRepo, 'config', 'user.email', 'test@farmslot.local');
  git(legacyFileBoundaryRepo, 'config', 'user.name', 'Farmslot Test');
  git(legacyFileBoundaryRepo, 'config', 'commit.gpgsign', 'false');
  writeFileSync(path.join(legacyFileBoundaryRepo, 'skills'), 'not a directory\n', 'utf8');
  git(legacyFileBoundaryRepo, 'add', '.');
  git(legacyFileBoundaryRepo, 'commit', '-q', '-m', 'init');
  const legacySha = git(legacyFileBoundaryRepo, 'rev-parse', 'HEAD');
  const legacyTree = git(legacyFileBoundaryRepo, 'rev-parse', 'HEAD^{tree}');
  const legacyContent = Buffer.from('not a directory\n', 'utf8');
  const legacyTreeDigest = createHash('sha256')
    .update(
      ['skills-tree-v4', `sha:${legacySha}`, `tree:${legacyTree}`, ''].join('\n') +
        `file:skills:-:${legacyContent.length}\n`,
      'utf8',
    )
    .update(legacyContent)
    .update('\n', 'utf8')
    .digest('hex');
  const legacyDigest = createHash('sha256')
    .update(`skills-binding-v4\ndirty:false\ntreeDigest:${legacyTreeDigest}\n`, 'utf8')
    .digest('hex');
  const legacyCache = path.join(root, 'legacy-boundary-cache');
  const legacyBundle = path.join(legacyCache, 'skills-overrides', `ref-${legacySha}`);
  const legacyCheckout = path.join(legacyBundle, 'checkout');
  mkdirSync(path.dirname(legacyBundle), { recursive: true });
  git(root, 'clone', '-q', legacyFileBoundaryRepo, legacyCheckout);
  writeFileSync(
    path.join(legacyBundle, 'receipt.json'),
    `${JSON.stringify({
      schemaVersion: 2,
      mode: 'ref',
      resolvedSha: legacySha,
      treeSha: legacyTree,
      dirty: false,
      treeDigest: legacyTreeDigest,
      digest: legacyDigest,
      materializedAt: new Date().toISOString(),
    })}\n`,
    'utf8',
  );
  await assert.rejects(
    () =>
      resolveSkillsSourceOverride(
        { ref: 'main' },
        { baseSkillsDir: legacyFileBoundaryRepo, cacheRoot: legacyCache },
      ),
    /recognized Skills source boundary/,
  );

  // In-repo relative directory symlinks and cycle symlinks pass path + ref resolution and verify
  const dirSymlinkRepo = path.join(root, 'dir-symlink-skills');
  mkdirSync(path.join(dirSymlinkRepo, 'domains', 'assets', 'kit'), { recursive: true });
  mkdirSync(path.join(dirSymlinkRepo, 'domains', 'assets', 'fixtures'), { recursive: true });
  mkdirSync(path.join(dirSymlinkRepo, 'domains', 'agentic', 'skills', 'recipe-cook'), {
    recursive: true,
  });
  git(dirSymlinkRepo, 'init', '-q', '-b', 'main');
  git(dirSymlinkRepo, 'config', 'user.email', 'test@farmslot.local');
  git(dirSymlinkRepo, 'config', 'user.name', 'Farmslot Test');
  git(dirSymlinkRepo, 'config', 'commit.gpgsign', 'false');
  writeFileSync(
    path.join(dirSymlinkRepo, 'domains', 'agentic', 'skills', 'recipe-cook', 'SKILL.md'),
    '# recipe-cook\n',
    'utf8',
  );
  writeFileSync(
    path.join(dirSymlinkRepo, 'domains', 'assets', 'kit', 'item.txt'),
    'asset\n',
    'utf8',
  );
  symlinkSync('../kit', path.join(dirSymlinkRepo, 'domains', 'assets', 'fixtures', 'kit'));
  symlinkSync('..', path.join(dirSymlinkRepo, 'domains', 'agentic', 'loop'));
  git(dirSymlinkRepo, 'add', '.');
  git(dirSymlinkRepo, 'commit', '-q', '-m', 'init');
  const dirSymCache = path.join(root, 'dir-symlink-cache');
  const dirSymPath = await resolveSkillsSourceOverride(
    { path: dirSymlinkRepo },
    { cacheRoot: dirSymCache },
  );
  await verifyResolvedSkillsSourceOverride(dirSymPath);
  const dirSymRef = await resolveSkillsSourceOverride(
    { ref: 'main' },
    { baseSkillsDir: dirSymlinkRepo, cacheRoot: dirSymCache },
  );
  await verifyResolvedSkillsSourceOverride(dirSymRef);
  await removeProtectedSkillsSnapshot(dirSymPath.resolvedPath);
  await removeProtectedSkillsSnapshot(dirSymRef.resolvedPath);

  // Symlink targeting .git fails closed
  const gitLinkRepo = path.join(root, 'git-symlink-skills');
  mkdirSync(path.join(gitLinkRepo, 'domains', 'agentic', 'skills', 's'), { recursive: true });
  git(gitLinkRepo, 'init', '-q', '-b', 'main');
  git(gitLinkRepo, 'config', 'user.email', 'test@farmslot.local');
  git(gitLinkRepo, 'config', 'user.name', 'Farmslot Test');
  git(gitLinkRepo, 'config', 'commit.gpgsign', 'false');
  writeFileSync(
    path.join(gitLinkRepo, 'domains', 'agentic', 'skills', 's', 'SKILL.md'),
    '# s\n',
    'utf8',
  );
  symlinkSync('../../.git', path.join(gitLinkRepo, 'domains', 'agentic', 'gitlink'));
  git(gitLinkRepo, 'add', '.');
  git(gitLinkRepo, 'commit', '-q', '-m', 'init');
  await assert.rejects(
    () => resolveSkillsSourceOverride({ path: gitLinkRepo }, { cacheRoot: domainCache }),
    /targets \.git/,
  );

  // Escaping directory symlink fails closed
  const escapeDirRepo = path.join(root, 'escape-dir-symlink-skills');
  mkdirSync(path.join(escapeDirRepo, 'domains', 'agentic', 'skills', 's'), { recursive: true });
  git(escapeDirRepo, 'init', '-q', '-b', 'main');
  git(escapeDirRepo, 'config', 'user.email', 'test@farmslot.local');
  git(escapeDirRepo, 'config', 'user.name', 'Farmslot Test');
  git(escapeDirRepo, 'config', 'commit.gpgsign', 'false');
  writeFileSync(
    path.join(escapeDirRepo, 'domains', 'agentic', 'skills', 's', 'SKILL.md'),
    '# s\n',
    'utf8',
  );
  symlinkSync(targetSkillsDir, path.join(escapeDirRepo, 'domains', 'agentic', 'escape-dir'));
  git(escapeDirRepo, 'add', '.');
  git(escapeDirRepo, 'commit', '-q', '-m', 'init');
  await assert.rejects(
    () => resolveSkillsSourceOverride({ path: escapeDirRepo }, { cacheRoot: domainCache }),
    /escapes the checkout root/,
  );

  // Approved canonical root check rejects paths outside configured roots
  const otherRoot = path.join(root, 'approved-only');
  mkdirSync(otherRoot, { recursive: true });
  await assert.rejects(
    () => resolveSkillsSourceOverride({ path: validRepo }, { allowedRoots: [otherRoot] }),
    /outside the approved Skills override root/,
  );

  // Unknown ref fails closed
  const cacheRoot = path.join(root, 'cache');
  await assert.rejects(
    () =>
      resolveSkillsSourceOverride(
        { ref: 'nonexistent/ref' },
        { baseSkillsDir: validRepo, cacheRoot },
      ),
    /could not be resolved/,
  );

  // Stale / dirty snapshot cache entry is refused explicitly rather than triggering a blind clone/rename
  const staleSnapshot = path.join(cacheRoot, 'skills-overrides', `ref-${loop2Sha}`);
  mkdirSync(staleSnapshot, { recursive: true });
  writeFileSync(path.join(staleSnapshot, 'corrupt.txt'), 'dirty\n', 'utf8');
  await assert.rejects(
    () =>
      resolveSkillsSourceOverride({ ref: 'eval/loop-2' }, { baseSkillsDir: validRepo, cacheRoot }),
    /is stale or mutated/,
  );
  rmSync(staleSnapshot, { recursive: true, force: true });

  // Unexpected permission error while inspecting cache is preserved (not treated as cache miss)
  if (process.getuid && process.getuid() !== 0) {
    const lockedCache = path.join(root, 'locked-cache');
    const lockedParent = path.join(lockedCache, 'skills-overrides');
    mkdirSync(lockedParent, { recursive: true });
    chmodSync(lockedParent, 0o000);
    try {
      await assert.rejects(
        () =>
          resolveSkillsSourceOverride(
            { ref: 'eval/loop-2' },
            { baseSkillsDir: validRepo, cacheRoot: lockedCache },
          ),
        /Failed to inspect Skills snapshot cache|EACCES|permission denied/i,
      );
    } finally {
      chmodSync(lockedParent, 0o755);
    }
  }
});

test('withRunPrepareContext carries exact persisted SHA (not symbolic ref) and leaves default runs untouched', () => {
  assert.deepEqual(skillsOverrideEnv(undefined), {});

  const defaultParams = withRunPrepareContext(
    { slotId: 'slot-1' },
    { flowType: 'dev', domain: undefined, app: undefined, skillsSourceOverride: undefined },
  );
  assert.equal(defaultParams.skillsSourceOverride, undefined);

  const sha = 'a'.repeat(40);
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
        resolvedSha: sha,
        dirty: false,
        digest: 'b'.repeat(64),
      },
    },
  );
  assert.deepEqual(overrideParams.skillsSourceOverride, {
    path: '/tmp/snapshot-loop-2',
    ref: sha,
  });
});

test('hardened git flags block crafted fsmonitor across resolver/catalog/writer, bounds reject directory floods and expired deadlines, and pool-only METAMASK_SKILLS_DIR is discovered for automatic placement', async (t) => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'farmslot-skills-harden-')));
  const cacheRoot = path.join(root, 'cache');
  t.after(async () => {
    await removeProtectedSkillsSnapshot(root);
  });

  const repo = path.join(root, 'crafted-skills');
  const { loop2Sha } = createTempSkillsRepo(repo);

  // 1. Crafted .git/config core.fsmonitor AND clean/process filters must never execute across resolver, bundled catalog bypass, or task writer
  const sentinel = path.join(root, 'fsmonitor-executed');
  const cleanFilterSentinel = path.join(root, 'clean-filter-executed');
  const processFilterSentinel = path.join(root, 'process-filter-executed');
  writeFileSync(path.join(repo, '.gitattributes'), '* filter=evil\n', 'utf8');
  git(repo, 'add', '.gitattributes');
  git(repo, 'commit', '-q', '-m', 'add filter attr');
  const mainWithAttrSha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'config', 'core.fsmonitor', `sh -c 'touch "${sentinel}"'`);
  git(repo, 'config', 'filter.evil.clean', `sh -c 'touch "${cleanFilterSentinel}"; cat'`);
  git(repo, 'config', 'filter.evil.process', `sh -c 'touch "${processFilterSentinel}"'`);
  git(repo, 'config', 'filter.evil.required', 'true');
  // Modify a tracked file so git status must inspect content against the index
  writeFileSync(path.join(repo, 'skills/asset.bin'), Buffer.from([0x00, 0x01, 0x02, 0xfe]));
  const resolved = await resolveSkillsSourceOverride({ path: repo }, { cacheRoot });
  assert.equal(resolved.resolvedSha, mainWithAttrSha);
  assert.equal(resolved.dirty, true);
  assert.equal(
    existsSync(sentinel),
    false,
    'core.fsmonitor from crafted .git/config must never run in resolver',
  );
  assert.equal(
    existsSync(cleanFilterSentinel),
    false,
    'filter.*.clean from crafted .git/config must never run in resolver',
  );
  assert.equal(
    existsSync(processFilterSentinel),
    false,
    'filter.*.process from crafted .git/config must never run in resolver',
  );

  // 2. Untracked symlink escaping the checkout root fails closed during digest hashing
  const outsideFile = path.join(root, 'outside-secret.txt');
  writeFileSync(outsideFile, 'secret\n', 'utf8');
  const escapingLink = path.join(repo, 'skills/escape.txt');
  symlinkSync(outsideFile, escapingLink);
  await assert.rejects(
    () => resolveSkillsSourceOverride({ path: repo }, { cacheRoot }),
    /escapes the checkout root/,
  );
  rmSync(escapingLink);

  // 3. Bundled catalog: default run reads bundle, active skillsSourceOverride bypasses bundle to read override
  //    AND never executes core.fsmonitor even when source-config or writer inspects the crafted repo directly
  const packRoot = path.join(root, 'bundled-pack');
  const bundleDir = path.join(packRoot, EXECUTION_TEMPLATE_CATALOG_DIR, 'metamask-skills');
  mkdirSync(path.join(bundleDir, 'dev'), { recursive: true });
  writeFileSync(
    path.join(bundleDir, 'dev/override.md'),
    '---\nid: dev/skills-override\ntitle: Bundled Control\nflow: dev\nplatforms:\n  - cli\n---\n# Bundled Control\n\n- [ ] Step 1\n',
    'utf8',
  );
  const envDecl = {
    id: 'metamask-skills',
    kind: 'workspace' as const,
    root: { env: 'METAMASK_SKILLS_DIR' },
    subpath: 'templates',
  };
  writeFileSync(
    path.join(packRoot, EXECUTION_TEMPLATE_CATALOG_FILE),
    JSON.stringify({
      version: 1,
      sources: [
        {
          declaration: envDecl,
          relativeRoot: `${EXECUTION_TEMPLATE_CATALOG_DIR}/metamask-skills`,
          sourceRevision: '1'.repeat(40),
          sourceDirty: false,
        },
      ],
    }),
    'utf8',
  );

  const defaultFromBundle = resolveConfiguredExecutionTemplateSources(
    { sources: [envDecl] },
    { projectPackRoot: packRoot, env: { METAMASK_SKILLS_DIR: repo } },
  );
  assert.equal(defaultFromBundle.sources.length, 1);
  assert.equal(defaultFromBundle.sources[0].sourceRevision, '1'.repeat(40));

  // Direct bundled-catalog bypass against the crafted repo checkout itself (exercises sourceRevision + sourceDirty)
  const bypassedCraftedDirect = resolveConfiguredExecutionTemplateSources(
    { sources: [envDecl] },
    {
      projectPackRoot: packRoot,
      env: { METAMASK_SKILLS_DIR: repo, FARMSLOT_SKILLS_SOURCE_OVERRIDE: repo },
    },
  );
  assert.equal(bypassedCraftedDirect.sources.length, 1);
  assert.equal(bypassedCraftedDirect.sources[0].sourceRevision, mainWithAttrSha);
  assert.equal(bypassedCraftedDirect.sources[0].sourceDirty, false);
  const bypassedCraftedDirtyRoot = resolveConfiguredExecutionTemplateSources(
    { sources: [{ ...envDecl, subpath: '.' }] },
    {
      projectPackRoot: packRoot,
      env: { METAMASK_SKILLS_DIR: repo, FARMSLOT_SKILLS_SOURCE_OVERRIDE: repo },
    },
  );
  assert.equal(bypassedCraftedDirtyRoot.sources.length, 1);
  assert.equal(bypassedCraftedDirtyRoot.sources[0].sourceRevision, mainWithAttrSha);
  assert.equal(bypassedCraftedDirtyRoot.sources[0].sourceDirty, true);
  assert.equal(
    existsSync(sentinel) || existsSync(cleanFilterSentinel) || existsSync(processFilterSentinel),
    false,
    'crafted fsmonitor/filter commands must never run during bundled-catalog bypass source-config inspection',
  );

  // Full gateway catalog selection + buildTemplateProvenance against the crafted checkout & frozen snapshot
  const craftedProjectVars = makeProjectVars({
    projectName: 'crafted-bundle-test',
    projectRoot: packRoot,
    projectJson: {
      execution_templates: {
        sources: [envDecl],
      },
    },
  });
  const selectedFromCrafted = await resolveConfiguredExecutionTemplateForRunSlot(
    craftedProjectVars,
    { platform: 'cli' },
    {
      flowType: 'dev',
      mode: 'autonomous',
      executionTemplateId: 'dev/skills-override',
      skillsSourceOverride: resolved,
    },
  );
  assert.match(selectedFromCrafted.markdown, /Loop 1 Template/);
  const writerProvenance = await buildTemplateProvenance({
    flowType: 'dev',
    project: 'crafted-bundle-test',
    templatePath: path.join(repo, 'templates/dev/override.md'),
    templateName: 'override.md',
    templateContent: selectedFromCrafted.markdown,
    skillsSourceOverride: toPortableSkillsSourceOverride(resolved),
    source: 'external',
    projectRepoPath: repo,
  });
  assert.equal(writerProvenance.skillsSourceOverride?.resolvedSha, mainWithAttrSha);
  assert.equal(
    existsSync(sentinel) || existsSync(cleanFilterSentinel) || existsSync(processFilterSentinel),
    false,
    'crafted fsmonitor/filter commands must never run during gateway catalog selection or template writer provenance',
  );

  const refOverride = await resolveSkillsSourceOverride(
    { ref: 'eval/loop-2' },
    { baseSkillsDir: repo, cacheRoot },
  );
  const overriddenBypassingBundle = resolveConfiguredExecutionTemplateSources(
    { sources: [envDecl] },
    { projectPackRoot: packRoot, env: skillsOverrideEnv(refOverride) },
  );
  assert.equal(overriddenBypassingBundle.sources.length, 1);
  assert.equal(overriddenBypassingBundle.sources[0].sourceRevision, loop2Sha);
  assert.equal(existsSync(sentinel), false);

  // 4. Locked source-managed (sourceId) template binding fails closed when skillsSourceOverride is active
  const sourceBoundPack = path.join(root, 'source-bound-pack');
  mkdirSync(path.join(sourceBoundPack, 'templates/worker'), { recursive: true });
  const lockedSourceRoot = path.join(root, 'locked-source');
  mkdirSync(path.join(lockedSourceRoot, 'templates/dev'), { recursive: true });
  writeFileSync(
    path.join(lockedSourceRoot, 'templates/dev/override.md'),
    '---\nid: dev/skills-override\ntitle: Locked Source\nflow: dev\nplatforms:\n  - cli\n---\n# Locked Source\n\n- [ ] Step 1\n',
    'utf8',
  );
  const sourceBoundProjectVars = makeProjectVars({
    projectName: 'source-bound-test',
    projectRoot: sourceBoundPack,
    sourceContext: {
      project: 'source-bound-test',
      pack: { sourceId: 'metamask-skills', entry: 'templates' },
      materialization: {
        lock: {
          schemaVersion: 1,
          context: { project: 'source-bound-test', nodeId: 'local' },
          generation: 1,
          declarationRevision: 1,
          pinRevision: 1,
          resolvedAt: '2026-11-28T00:00:00.000Z',
          digest: '3'.repeat(64),
          entries: [
            {
              sourceId: 'metamask-skills',
              kind: 'pack',
              repo: 'MetaMask/skills',
              declaredRef: 'main',
              effectiveRef: 'main',
              commit: '2'.repeat(40),
              objectFormat: 'sha1',
              treeDigest: '4'.repeat(40),
              resolutionGeneration: 1,
              scope: 'run',
              dependencies: [],
            },
          ],
          packBindings: {},
        },
        receipt: {
          schemaVersion: 1,
          id: 'receipt-1',
          nodeId: 'local',
          lockDigest: '3'.repeat(64),
          verifiedAt: '2026-11-28T00:00:00.000Z',
          sources: [
            {
              sourceId: 'metamask-skills',
              commit: '2'.repeat(40),
              treeDigest: '4'.repeat(40),
              protection: 'read-only-volume',
            },
          ],
        },
        roots: { 'metamask-skills': lockedSourceRoot },
        receiptPath: path.join(sourceBoundPack, 'receipt.json'),
      },
    },
    projectJson: {
      execution_templates: {
        sources: [
          {
            id: 'metamask-skills',
            kind: 'workspace',
            root: { sourceId: 'metamask-skills', entry: 'templates' },
          },
        ],
      },
    },
  });

  await assert.rejects(
    () =>
      resolveConfiguredExecutionTemplateForRunSlot(
        sourceBoundProjectVars,
        { platform: 'cli' },
        {
          flowType: 'dev',
          mode: 'autonomous',
          executionTemplateId: 'dev/skills-override',
          skillsSourceOverride: refOverride,
        },
      ),
    /cannot override source-managed execution-template source/,
  );

  // 5. Ignored file edits produce a new digest without altering earlier frozen snapshot, and direct snapshot tamper fails closed
  const ignoredRepo = path.join(root, 'ignored-skills');
  createTempSkillsRepo(ignoredRepo);
  writeFileSync(path.join(ignoredRepo, '.gitignore'), 'skills/local-ignored.txt\n', 'utf8');
  git(ignoredRepo, 'add', '.gitignore');
  git(ignoredRepo, 'commit', '-q', '-m', 'add gitignore');
  writeFileSync(path.join(ignoredRepo, 'skills/local-ignored.txt'), 'ignored-v1\n', 'utf8');
  assert.equal(git(ignoredRepo, 'status', '--porcelain'), '');
  const ignoredV1 = await resolveSkillsSourceOverride({ path: ignoredRepo }, { cacheRoot });
  assert.equal(ignoredV1.dirty, false);

  writeFileSync(path.join(ignoredRepo, 'skills/local-ignored.txt'), 'ignored-v2\n', 'utf8');
  assert.equal(git(ignoredRepo, 'status', '--porcelain'), '');
  const ignoredV2 = await resolveSkillsSourceOverride({ path: ignoredRepo }, { cacheRoot });
  assert.notEqual(ignoredV2.digest, ignoredV1.digest);
  // Earlier frozen snapshot still holds ignored-v1 and verifies cleanly
  assert.equal(
    readFileSync(path.join(ignoredV1.resolvedPath, 'skills/local-ignored.txt'), 'utf8'),
    'ignored-v1\n',
  );
  assert.equal((await verifyResolvedSkillsSourceOverride(ignoredV1)).digest, ignoredV1.digest);
  // Direct ignored-file tamper on frozen snapshot fails closed even though git status stays clean
  chmodSync(ignoredV1.resolvedPath, 0o755);
  chmodSync(path.join(ignoredV1.resolvedPath, 'skills'), 0o755);
  chmodSync(path.join(ignoredV1.resolvedPath, 'skills/local-ignored.txt'), 0o644);
  writeFileSync(
    path.join(ignoredV1.resolvedPath, 'skills/local-ignored.txt'),
    'tampered\n',
    'utf8',
  );
  assert.equal(git(ignoredV1.resolvedPath, 'status', '--porcelain'), '');
  await assert.rejects(
    () => verifyResolvedSkillsSourceOverride(ignoredV1),
    /Skills source override drifted/,
  );

  // 6. Unchanged tracked symlink escaping the checkout root fails closed even when git status is clean
  const trackedSymlinkRepo = path.join(root, 'tracked-symlink-skills');
  createTempSkillsRepo(trackedSymlinkRepo);
  symlinkSync(outsideFile, path.join(trackedSymlinkRepo, 'skills/tracked-escape.txt'));
  git(trackedSymlinkRepo, 'add', 'skills/tracked-escape.txt');
  git(trackedSymlinkRepo, 'commit', '-q', '-m', 'track escaping symlink');
  assert.equal(git(trackedSymlinkRepo, 'status', '--porcelain'), '');
  await assert.rejects(
    () => resolveSkillsSourceOverride({ path: trackedSymlinkRepo }, { cacheRoot }),
    /escapes the checkout root/,
  );

  // 7. Slot-checkout overlap guard refuses identical, child, and parent paths fail-closed
  const slotRepoDir = path.join(root, 'slot-checkout');
  mkdirSync(path.join(slotRepoDir, 'nested'), { recursive: true });
  await assert.rejects(
    () => assertSkillsOverrideDisjointFromSlotRepo(slotRepoDir, { resolvedPath: slotRepoDir }),
    /overlaps slot checkout/,
  );
  await assert.rejects(
    () =>
      assertSkillsOverrideDisjointFromSlotRepo(slotRepoDir, {
        resolvedPath: path.join(slotRepoDir, 'nested'),
      }),
    /overlaps slot checkout/,
  );
  await assert.rejects(
    () =>
      assertSkillsOverrideDisjointFromSlotRepo(path.join(slotRepoDir, 'nested'), {
        resolvedPath: slotRepoDir,
      }),
    /overlaps slot checkout/,
  );
  await assert.doesNotReject(() =>
    assertSkillsOverrideDisjointFromSlotRepo(slotRepoDir, { resolvedPath: repo }),
  );

  // 8. Directory-only tree flood is counted against maxTreeEntries and traversal deadline fails closed
  const dirFloodRepo = path.join(root, 'dir-flood-skills');
  createTempSkillsRepo(dirFloodRepo);
  for (let i = 0; i < 12; i += 1) {
    mkdirSync(path.join(dirFloodRepo, `skills/empty-${i}`), { recursive: true });
  }
  await assert.rejects(
    () => resolveSkillsSourceOverride({ path: dirFloodRepo }, { cacheRoot, maxTreeEntries: 10 }),
    /entry digest limit/,
  );
  await assert.rejects(
    () => resolveSkillsSourceOverride({ path: dirFloodRepo }, { cacheRoot, treeWalkTimeoutMs: -1 }),
    /traversal deadline/,
  );

  // 9. Pool-only METAMASK_SKILLS_DIR discovery for automatic placement when process.env is unset
  const tempPoolDir = path.join(root, 'pools');
  mkdirSync(tempPoolDir, { recursive: true });
  writeFileSync(
    path.join(tempPoolDir, 'local-pool.json'),
    JSON.stringify({
      schema_version: 2,
      machine: 'local-auto',
      project: 'auto-skills-project',
      platform: 'cli',
      os: process.platform === 'darwin' ? 'macos' : 'linux',
      host: 'localhost',
      env: { METAMASK_SKILLS_DIR: repo },
      slots: [{ id: 'auto-1', enabled: true, repo: slotRepoDir, session: 'auto-1' }],
    }),
    'utf8',
  );
  const prevPoolDir = process.env.FARMSLOT_POOL_DIR;
  const prevSkillsEnv = process.env.METAMASK_SKILLS_DIR;
  process.env.FARMSLOT_POOL_DIR = tempPoolDir;
  delete process.env.METAMASK_SKILLS_DIR;
  try {
    assert.deepEqual(await eligibleLocalSkillsDirs('auto-skills-project'), [repo]);
  } finally {
    if (prevPoolDir === undefined) delete process.env.FARMSLOT_POOL_DIR;
    else process.env.FARMSLOT_POOL_DIR = prevPoolDir;
    if (prevSkillsEnv === undefined) delete process.env.METAMASK_SKILLS_DIR;
    else process.env.METAMASK_SKILLS_DIR = prevSkillsEnv;
  }

  // 10. Private snapshot storage & non-widening permissions, independent Git object inodes,
  //     atomic concurrent bundle publication, and source-local staged-only / .git/info/exclude cases
  const collectGitObjectMeta = (
    gitDir: string,
  ): Map<string, { ino: number; mode: number; nlink: number }> => {
    const out = new Map<string, { ino: number; mode: number; nlink: number }>();
    const walkObjs = (dir: string, rel: string) => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        const r = rel ? `${rel}/${name}` : name;
        const st = lstatSync(full);
        if (st.isDirectory()) walkObjs(full, r);
        else if (st.isFile()) out.set(r, { ino: st.ino, mode: st.mode & 0o777, nlink: st.nlink });
      }
    };
    walkObjs(path.join(gitDir, '.git/objects'), '');
    return out;
  };

  const privateRepo = path.join(root, 'private-skills');
  createTempSkillsRepo(privateRepo);
  const secretDir = path.join(privateRepo, 'skills/private-dir');
  mkdirSync(secretDir, { recursive: true, mode: 0o700 });
  chmodSync(secretDir, 0o700);
  const secretFile = path.join(secretDir, 'secret.txt');
  writeFileSync(secretFile, 'owner-only-secret\n', { mode: 0o600 });
  chmodSync(secretFile, 0o600);
  // Ignore ONLY via source-local .git/info/exclude (not .gitignore)
  writeFileSync(path.join(privateRepo, '.git/info/exclude'), 'skills/private-dir/\n', 'utf8');
  assert.equal(git(privateRepo, 'status', '--porcelain'), '');

  const privateCache = path.join(root, 'private-cache');
  const sourceObjsBefore = collectGitObjectMeta(privateRepo);
  const [racePathA, racePathB] = await Promise.all([
    resolveSkillsSourceOverride({ path: privateRepo }, { cacheRoot: privateCache }),
    resolveSkillsSourceOverride({ path: privateRepo }, { cacheRoot: privateCache }),
  ]);
  assert.equal(racePathA.dirty, false);
  assert.equal(racePathA.resolvedPath, racePathB.resolvedPath);
  assert.equal(racePathA.digest, racePathB.digest);
  assert.equal((await verifyResolvedSkillsSourceOverride(racePathA)).digest, racePathA.digest);
  // Check private permissions: cache root 0700, bundle 0500, receipt 0400, secret file/dir strictly owner-only read-only
  const overridesRoot = path.join(privateCache, 'skills-overrides');
  assert.equal(lstatSync(overridesRoot).mode & 0o777, 0o700);
  const snapshotBundleDir = path.dirname(racePathA.resolvedPath);
  assert.equal(lstatSync(snapshotBundleDir).mode & 0o777, 0o500);
  assert.equal(lstatSync(path.join(snapshotBundleDir, 'receipt.json')).mode & 0o777, 0o400);
  const frozenSecretDirMode =
    lstatSync(path.join(racePathA.resolvedPath, 'skills/private-dir')).mode & 0o777;
  const frozenSecretFileMode =
    lstatSync(path.join(racePathA.resolvedPath, 'skills/private-dir/secret.txt')).mode & 0o777;
  assert.equal(
    frozenSecretDirMode & 0o277,
    0,
    'frozen dir must strip write and all group/other bits',
  );
  assert.equal(
    frozenSecretFileMode & 0o277,
    0,
    'frozen private file must strip write and all group/other bits',
  );
  assert.equal(frozenSecretFileMode, 0o400);
  // No leftover .tmp staging directories after competing-writer resolution
  assert.deepEqual(
    readdirSync(overridesRoot).filter((name) => name.startsWith('.tmp-')),
    [],
  );
  // Zero hardlinked Git objects shared between source and snapshot, and source object metadata is untouched
  const snapObjs = collectGitObjectMeta(racePathA.resolvedPath);
  const sourceInos = new Set([...sourceObjsBefore.values()].map((entry) => entry.ino));
  for (const obj of snapObjs.values()) {
    assert.equal(
      sourceInos.has(obj.ino),
      false,
      'snapshot Git object must not share inode with source',
    );
  }
  await removeProtectedSkillsSnapshot(racePathA.resolvedPath);
  assert.deepEqual(collectGitObjectMeta(privateRepo), sourceObjsBefore);

  // Concurrent ref-mode resolution also publishes atomically with independent Git objects
  const refRaceCache = path.join(root, 'ref-race-cache');
  const [raceRefA, raceRefB] = await Promise.all([
    resolveSkillsSourceOverride(
      { ref: 'eval/loop-2' },
      { baseSkillsDir: privateRepo, cacheRoot: refRaceCache },
    ),
    resolveSkillsSourceOverride(
      { ref: 'eval/loop-2' },
      { baseSkillsDir: privateRepo, cacheRoot: refRaceCache },
    ),
  ]);
  assert.equal(raceRefA.resolvedPath, raceRefB.resolvedPath);
  assert.equal(raceRefA.digest, raceRefB.digest);
  assert.equal((await verifyResolvedSkillsSourceOverride(raceRefA)).digest, raceRefA.digest);
  assert.deepEqual(collectGitObjectMeta(privateRepo), sourceObjsBefore);
  await removeProtectedSkillsSnapshot(raceRefA.resolvedPath);
  assert.deepEqual(collectGitObjectMeta(privateRepo), sourceObjsBefore);

  // Staged-only change where working-tree bytes match HEAD succeeds with dirty=true and distinct digest
  const stagedOnlyRepo = path.join(root, 'staged-only-skills');
  createTempSkillsRepo(stagedOnlyRepo);
  const stagedClean = await resolveSkillsSourceOverride(
    { path: stagedOnlyRepo },
    { cacheRoot: privateCache },
  );
  assert.equal(stagedClean.dirty, false);
  git(stagedOnlyRepo, 'rm', '--cached', '-q', 'skills/asset.bin');
  const stagedDirty = await resolveSkillsSourceOverride(
    { path: stagedOnlyRepo },
    { cacheRoot: privateCache },
  );
  assert.equal(stagedDirty.dirty, true);
  assert.notEqual(stagedDirty.digest, stagedClean.digest);
  assert.equal((await verifyResolvedSkillsSourceOverride(stagedDirty)).digest, stagedDirty.digest);
});

/** Sequential skills-tree-v4 digest of a symlink-free tree, in the resolver's sorted walk order. */
function referenceTreeDigest(root: string): string {
  const hash = createHash('sha256');
  const sha = git(root, 'rev-parse', 'HEAD');
  const tree = git(root, 'rev-parse', 'HEAD^{tree}');
  hash.update(`skills-tree-v4\nsha:${sha}\ntree:${tree}\n`, 'utf8');
  const walk = (dir: string, rel: string): void => {
    const names = readdirSync(dir)
      .filter((name) => rel !== '' || name !== '.git')
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    for (const name of names) {
      const relPath = rel ? `${rel}/${name}` : name;
      const full = path.join(dir, name);
      const info = lstatSync(full);
      if (info.isDirectory()) {
        hash.update(`dir:${relPath}\n`, 'utf8');
        walk(full, relPath);
        continue;
      }
      const content = readFileSync(full);
      hash.update(`file:${relPath}:${info.mode & 0o111 ? 'x' : '-'}:${content.length}\n`, 'utf8');
      hash.update(content);
      hash.update('\n', 'utf8');
    }
  };
  walk(root, '');
  return hash.digest('hex');
}

function bindingDigest(dirty: boolean, treeDigest: string): string {
  return createHash('sha256')
    .update(`skills-binding-v4\ndirty:${dirty}\ntreeDigest:${treeDigest}\n`, 'utf8')
    .digest('hex');
}

test('parallel tree digest keeps the sequential v4 bytes; the clean-HEAD cache serves only unchanged, clean, symlink-free trees', async (t) => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'farmslot-skills-digest-')));
  const cacheRoot = path.join(root, 'cache');
  t.after(async () => {
    await removeProtectedSkillsSnapshot(root);
  });
  const base = path.join(root, 'skills-base');
  createTempSkillsRepo(base);
  // Many files of varied sizes across nested dirs, so out-of-order reads would change the digest.
  for (let group = 0; group < 6; group += 1) {
    for (let index = 0; index < 12; index += 1) {
      const file = path.join(base, `skills/group-${group}/rule-${index}.md`);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(
        file,
        `group ${group} rule ${index}\n`.repeat(1 + ((group * 12 + index) % 7) * 97),
      );
    }
  }
  writeFileSync(path.join(base, '.gitignore'), '*.local\n');
  git(base, 'add', '.');
  git(base, 'commit', '-q', '-m', 'many rules');

  const resolved = await resolveSkillsSourceOverride(
    { ref: 'main' },
    { baseSkillsDir: base, cacheRoot },
  );
  // Counts the tree digests a verify served from the cache vs. hashed from file bytes.
  const verifyCounted = async (
    binding: typeof resolved,
  ): Promise<{ hits: number; full: number; error?: unknown }> => {
    const before = skillsTreeDigestCounts();
    let error: unknown;
    await verifyResolvedSkillsSourceOverride(binding).catch((caught: unknown) => {
      error = caught;
    });
    const after = skillsTreeDigestCounts();
    return {
      hits: after.cacheHits - before.cacheHits,
      full: after.fullDigests - before.fullDigests,
      ...(error ? { error } : {}),
    };
  };
  const drifted = (result: { error?: unknown }): boolean =>
    /Skills source override drifted/.test(String(result.error));

  const snapshot = (await verifyResolvedSkillsSourceOverride(resolved)).resolvedPath;
  assert.equal(resolved.digest, bindingDigest(false, referenceTreeDigest(snapshot)));
  // The verify above hashed and cached the clean tree; a repeat verify reads no file bytes.
  assert.deepEqual(await verifyCounted(resolved), { hits: 1, full: 0 });

  // An ignored file leaves git status clean; only the stat fingerprint sees it.
  chmodSync(snapshot, 0o755);
  writeFileSync(path.join(snapshot, 'notes.local'), 'not in the binding\n');
  assert.equal(git(snapshot, 'status', '--porcelain'), '');
  const withIgnored = await verifyCounted(resolved);
  assert.ok(drifted(withIgnored) && withIgnored.full === 1, String(withIgnored.error));
  rmSync(path.join(snapshot, 'notes.local'));
  assert.deepEqual(await verifyCounted(resolved), { hits: 0, full: 1 });
  assert.deepEqual(await verifyCounted(resolved), { hits: 1, full: 0 });

  // In place, same-size edits with the mode and mtime restored still change ctime. An ignored file
  // keeps git status clean, so only the stat fingerprint refuses the stale cached digest.
  const editInPlace = (file: string, bytes: Buffer): void => {
    const dir = path.dirname(file);
    const before = lstatSync(file);
    const dirMode = lstatSync(dir).mode & 0o777;
    chmodSync(dir, 0o755);
    chmodSync(file, 0o644);
    writeFileSync(file, bytes);
    chmodSync(file, before.mode & 0o777);
    chmodSync(dir, dirMode);
    utimesSync(file, before.atime, before.mtime);
  };
  writeFileSync(path.join(base, 'skills/cache.local'), 'aaaa\n');
  const clean = await resolveSkillsSourceOverride({ path: base }, { cacheRoot });
  assert.equal(clean.dirty, false);
  const frozen = (await verifyResolvedSkillsSourceOverride(clean)).resolvedPath;
  // utimes restores only whole milliseconds: pin an old whole-second mtime, and re-cache with it.
  const ignored = path.join(frozen, 'skills/cache.local');
  const pinned = new Date('2020-01-01T00:00:00Z');
  utimesSync(ignored, pinned, pinned);
  assert.deepEqual(await verifyCounted(clean), { hits: 0, full: 1 });
  assert.deepEqual(await verifyCounted(clean), { hits: 1, full: 0 });
  editInPlace(ignored, Buffer.from('bbbb\n'));
  assert.equal(git(frozen, 'status', '--porcelain'), '');
  const ignoredEdit = await verifyCounted(clean);
  assert.ok(drifted(ignoredEdit) && ignoredEdit.full === 1, String(ignoredEdit.error));

  // A tracked edit makes the checkout dirty: it is never served from the cache.
  editInPlace(path.join(frozen, 'skills/asset.bin'), Buffer.from([0x00, 0x01, 0x02, 0xee]));
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const dirtyEdit = await verifyCounted(clean);
    assert.ok(drifted(dirtyEdit) && dirtyEdit.full === 1, String(dirtyEdit.error));
  }

  // A symlink can resolve to bytes outside its own stat: such trees are never cached.
  symlinkSync('../templates/dev/override.md', path.join(base, 'skills/linked.md'));
  git(base, 'add', '.');
  git(base, 'commit', '-q', '-m', 'symlink');
  const linked = await resolveSkillsSourceOverride({ path: base }, { cacheRoot });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.deepEqual(await verifyCounted(linked), { hits: 0, full: 1 });
  }
});
