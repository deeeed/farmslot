import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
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

import {
  assertSkillsOverrideDisjointFromSlotRepo,
  assertSkillsOverrideSlotHostCompatible,
  resolveSkillsSourceOverride,
  skillsOverrideEnv,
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

test('path-mode override binds digest to tracked, untracked, and binary bytes and detects drift fail-closed', async (t) => {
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

  // Verification passes while bytes match
  const verifiedClean = await verifyResolvedSkillsSourceOverride(clean);
  assert.equal(verifiedClean.digest, clean.digest);

  // Untracked file edit changes digest even when filename stays identical
  const untrackedFile = path.join(repo, 'skills/untracked-rule.md');
  writeFileSync(untrackedFile, 'v1 content\n', 'utf8');
  const untrackedV1 = await resolveSkillsSourceOverride({ path: repo });
  assert.equal(untrackedV1.dirty, true);
  assert.notEqual(untrackedV1.digest, clean.digest);

  writeFileSync(untrackedFile, 'v2 mutated content\n', 'utf8');
  const untrackedV2 = await resolveSkillsSourceOverride({ path: repo });
  assert.notEqual(untrackedV2.digest, untrackedV1.digest);

  // Drift verification refuses the stale binding after untracked byte mutation
  await assert.rejects(
    () => verifyResolvedSkillsSourceOverride(untrackedV1),
    /Skills source override drifted/,
  );

  // Binary file edit changes digest too
  writeFileSync(path.join(repo, 'skills/asset.bin'), Buffer.from([0x00, 0x01, 0x02, 0xee]));
  const binaryV1 = await resolveSkillsSourceOverride({ path: repo });
  assert.notEqual(binaryV1.digest, untrackedV2.digest);

  writeFileSync(path.join(repo, 'skills/asset.bin'), Buffer.from([0x00, 0x01, 0x02, 0xdd]));
  const binaryV2 = await resolveSkillsSourceOverride({ path: repo });
  assert.notEqual(binaryV2.digest, binaryV1.digest);

  await assert.rejects(
    () => verifyResolvedSkillsSourceOverride(binaryV1),
    /Skills source override drifted/,
  );
});

test('ref-mode override materializes isolated snapshot, verifies detached SHA without symbolic ref lookup, and drives shared catalog', async (t) => {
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
});

test('fail-closed validation rejects unsafe paths, git subdirectories, non-skills repos, stale/unreadable caches, and remote slots', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'farmslot-skills-bad-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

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
    () => resolveSkillsSourceOverride({ ref: 'nonexistent/ref' }, { baseSkillsDir: validRepo, cacheRoot }),
    /could not be resolved/,
  );

  // Stale / dirty snapshot cache entry is refused explicitly rather than triggering a blind clone/rename
  const staleSnapshot = path.join(cacheRoot, 'skills-overrides', loop2Sha);
  mkdirSync(staleSnapshot, { recursive: true });
  writeFileSync(path.join(staleSnapshot, 'corrupt.txt'), 'dirty\n', 'utf8');
  await assert.rejects(
    () => resolveSkillsSourceOverride({ ref: 'eval/loop-2' }, { baseSkillsDir: validRepo, cacheRoot }),
    /stale, dirty, or does not match commit/,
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

  // Remote slot host incompatibility fails closed
  assert.doesNotThrow(() =>
    assertSkillsOverrideSlotHostCompatible(
      { slotId: 'local-1', host: 'localhost', machine: 'mini' },
      { resolvedPath: validRepo },
    ),
  );
  assert.throws(
    () =>
      assertSkillsOverrideSlotHostCompatible(
        { slotId: 'remote-1', host: 'remote-box.example.com', machine: 'remote-box' },
        { resolvedPath: validRepo },
      ),
    /cannot be applied to remote slot/,
  );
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

test('hardened git flags block crafted fsmonitor, untracked escaping symlinks fail closed, and bundled/source-bound catalogs honor or refuse override', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'farmslot-skills-harden-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repo = path.join(root, 'crafted-skills');
  const { mainSha, loop2Sha } = createTempSkillsRepo(repo);

  // 1. Crafted .git/config core.fsmonitor must never execute on the gateway host
  const sentinel = path.join(root, 'fsmonitor-executed');
  git(repo, 'config', 'core.fsmonitor', `sh -c 'touch "${sentinel}"'`);
  const resolved = await resolveSkillsSourceOverride({ path: repo });
  assert.equal(resolved.resolvedSha, mainSha);
  assert.equal(
    existsSync(sentinel),
    false,
    'core.fsmonitor from crafted .git/config must never run',
  );

  // 2. Untracked symlink escaping the checkout root fails closed during digest hashing
  const outsideFile = path.join(root, 'outside-secret.txt');
  writeFileSync(outsideFile, 'secret\n', 'utf8');
  const escapingLink = path.join(repo, 'skills/escape.txt');
  symlinkSync(outsideFile, escapingLink);
  await assert.rejects(
    () => resolveSkillsSourceOverride({ path: repo }),
    /escapes the checkout root/,
  );
  rmSync(escapingLink);

  // 3. Bundled catalog: default run reads bundle, active skillsSourceOverride bypasses bundle to read override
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

  const refOverride = await resolveSkillsSourceOverride(
    { ref: 'eval/loop-2' },
    { baseSkillsDir: repo, cacheRoot: path.join(root, 'cache') },
  );
  const overriddenBypassingBundle = resolveConfiguredExecutionTemplateSources(
    { sources: [envDecl] },
    { projectPackRoot: packRoot, env: skillsOverrideEnv(refOverride) },
  );
  assert.equal(overriddenBypassingBundle.sources.length, 1);
  assert.equal(overriddenBypassingBundle.sources[0].sourceRevision, loop2Sha);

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

  // 5. Ignored file edits change digest and trigger drift refusal without changing HEAD or git status
  const ignoredRepo = path.join(root, 'ignored-skills');
  createTempSkillsRepo(ignoredRepo);
  writeFileSync(path.join(ignoredRepo, '.gitignore'), 'skills/local-ignored.txt\n', 'utf8');
  git(ignoredRepo, 'add', '.gitignore');
  git(ignoredRepo, 'commit', '-q', '-m', 'add gitignore');
  writeFileSync(path.join(ignoredRepo, 'skills/local-ignored.txt'), 'ignored-v1\n', 'utf8');
  assert.equal(git(ignoredRepo, 'status', '--porcelain'), '');
  const ignoredV1 = await resolveSkillsSourceOverride({ path: ignoredRepo });
  assert.equal(ignoredV1.dirty, false);

  writeFileSync(path.join(ignoredRepo, 'skills/local-ignored.txt'), 'ignored-v2\n', 'utf8');
  assert.equal(git(ignoredRepo, 'status', '--porcelain'), '');
  const ignoredV2 = await resolveSkillsSourceOverride({ path: ignoredRepo });
  assert.notEqual(ignoredV2.digest, ignoredV1.digest);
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
    () => resolveSkillsSourceOverride({ path: trackedSymlinkRepo }),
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
    () => assertSkillsOverrideDisjointFromSlotRepo(path.join(slotRepoDir, 'nested'), { resolvedPath: slotRepoDir }),
    /overlaps slot checkout/,
  );
  await assert.doesNotReject(() =>
    assertSkillsOverrideDisjointFromSlotRepo(slotRepoDir, { resolvedPath: repo }),
  );
});
