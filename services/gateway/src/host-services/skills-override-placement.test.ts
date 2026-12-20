import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { main } from '../../../../scripts/lib/skills-snapshot-node.mjs';
import type { SlotVars } from '../core/config.js';

import {
  materializeSkillsOverrideOnSlot,
  resolveSkillsSourceOverrideForPlacement,
  type SkillsSnapshotNodeIo,
} from './skills-override-placement.js';
import {
  removeProtectedSkillsSnapshot,
  resolveSkillsSourceOverride,
  skillsOverrideEnv,
} from './skills-source-override.js';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();

/** A gateway cache and a second directory that plays the node, where the real node program runs. */
async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'skills-placement-')));
  t.after(() => removeProtectedSkillsSnapshot(root));
  const repo = path.join(root, 'skills');
  await mkdir(path.join(repo, 'skills/cook'), { recursive: true });
  await writeFile(path.join(repo, 'skills/cook/SKILL.md'), 'loop 2\n');
  await writeFile(path.join(repo, 'skills/cook/run.sh'), '#!/bin/sh\n', { mode: 0o755 });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '.');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'loop');
  const override = await resolveSkillsSourceOverride(
    { ref: 'main' },
    { baseSkillsDir: repo, cacheRoot: path.join(root, 'gateway-cache') },
  );
  const nodeRoot = path.join(root, 'node');
  const slot = (slotId: string, remoteRepo = path.join(root, 'slots', slotId)) => {
    const vars: Partial<SlotVars> = {
      slotId,
      host: 'node.invalid',
      machine: 'node',
      remoteRepo,
      machineEnv: { FARMSLOT_NODE_DIR: nodeRoot },
    };
    return vars as SlotVars;
  };
  const uploads: string[] = [];
  const io: SkillsSnapshotNodeIo = {
    run: (_slot, request) => main(request),
    upload: async (_slot, remotePath, archive) => {
      uploads.push(remotePath);
      await writeFile(remotePath, archive);
    },
  };
  const nodeCache = path.join(nodeRoot, '.farm-cache/skills-overrides');
  return { root, repo, override, slot, io, uploads, nodeCache };
}

test('a remote slot consumes a verified read-only copy on its node, sent once per node', async (t) => {
  const { override, slot, io, uploads, nodeCache } = await fixture(t);
  const [first, second] = await Promise.all([
    materializeSkillsOverrideOnSlot(slot('s-1'), override, io),
    materializeSkillsOverrideOnSlot(slot('s-2'), override, io),
  ]);
  await materializeSkillsOverrideOnSlot(slot('s-1'), override, io);

  assert.equal(uploads.length, 1);
  assert.equal(first.resolvedPath, second.resolvedPath);
  assert.ok(first.resolvedPath.startsWith(`${nodeCache}/ref-${override.resolvedSha}-`));
  assert.deepEqual(
    { ...first, resolvedPath: override.resolvedPath },
    override,
    'only the path differs from the run binding',
  );
  assert.equal(skillsOverrideEnv(first).METAMASK_SKILLS_DIR, first.resolvedPath);
  assert.equal(skillsOverrideEnv(first).FARMSLOT_SKILLS_SOURCE_OVERRIDE, first.resolvedPath);

  assert.equal(
    await readFile(path.join(first.resolvedPath, 'skills/cook/SKILL.md'), 'utf8'),
    'loop 2\n',
  );
  assert.equal(git(first.resolvedPath, 'rev-parse', 'HEAD'), override.resolvedSha);
  const mode = async (file: string) =>
    (await stat(path.join(first.resolvedPath, file))).mode & 0o777;
  assert.equal(await mode('skills/cook/SKILL.md'), 0o400);
  assert.equal(await mode('skills/cook/run.sh'), 0o500);
  assert.equal(await mode('..'), 0o500);
  assert.deepEqual(
    (await readdir(nodeCache)).filter((name) => name.startsWith('.tmp-')),
    [],
  );
});

test('a mutated node copy is refused instead of reused or replaced', async (t) => {
  const { override, slot, io, uploads } = await fixture(t);
  const { resolvedPath } = await materializeSkillsOverrideOnSlot(slot('s-1'), override, io);
  const skill = path.join(resolvedPath, 'skills/cook/SKILL.md');
  await chmod(skill, 0o600);
  await assert.rejects(
    materializeSkillsOverrideOnSlot(slot('s-1'), override, io),
    /stale or mutated/,
    'lost read-only protection',
  );
  await appendFile(skill, 'edited\n');
  await chmod(skill, 0o400);
  await assert.rejects(
    materializeSkillsOverrideOnSlot(slot('s-1'), override, io),
    /stale or mutated/,
    'changed bytes',
  );
  assert.equal(uploads.length, 1);
});

test('a gateway snapshot that lost its read-only modes is not sent', async (t) => {
  const { override, slot, io, uploads } = await fixture(t);
  await chmod(path.join(override.resolvedPath, 'skills/cook/SKILL.md'), 0o600);
  await assert.rejects(
    materializeSkillsOverrideOnSlot(slot('s-1'), override, io),
    /stale or mutated \(checkout\/skills\/cook\/SKILL\.md has mode 600\)/,
  );
  assert.equal(uploads.length, 0);
});

test('a delivery that arrives damaged publishes nothing and can be retried', async (t) => {
  const { root, override, slot, io, nodeCache } = await fixture(t);
  const other = path.join(root, 'other');
  await mkdir(other);
  await writeFile(path.join(other, 'receipt.json'), '{}');
  const wrongArchive = execFileSync('tar', ['-czf', '-', '-C', other, '.']);
  for (const damaged of [Buffer.from('not an archive'), wrongArchive]) {
    await assert.rejects(
      materializeSkillsOverrideOnSlot(slot('s-1'), override, {
        ...io,
        upload: (_slot, remotePath) => writeFile(remotePath, damaged),
      }),
    );
    assert.deepEqual(await readdir(nodeCache), []);
  }
  await materializeSkillsOverrideOnSlot(slot('s-1'), override, io);
});

test('a receipt that does not carry the run binding is refused', async (t) => {
  const { override, slot, io } = await fixture(t);
  await assert.rejects(
    materializeSkillsOverrideOnSlot(slot('s-1'), override, {
      ...io,
      run: (_slot, request) => main({ ...request, digest: '0'.repeat(64) }),
    }),
    /receipt does not match the run binding/,
  );
});

test('a slot checkout that contains the node cache is refused before anything is sent', async (t) => {
  const { root, override, slot, io, uploads } = await fixture(t);
  await assert.rejects(
    materializeSkillsOverrideOnSlot(slot('s-1', path.join(root, 'node')), override, io),
    /overlaps slot checkout/,
  );
  assert.equal(uploads.length, 0);
});

test('a ref for a remote slot resolves in the gateway checkout, not at the node path', async (t) => {
  const { root, repo, override, slot } = await fixture(t);
  const pool = path.join(root, 'pool');
  await mkdir(pool);
  const saved = { ...process.env };
  t.after(() => {
    for (const name of ['FARMSLOT_POOL_DIR', 'METAMASK_SKILLS_DIR'])
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
  });
  process.env.FARMSLOT_POOL_DIR = pool;
  process.env.METAMASK_SKILLS_DIR = repo;
  const remote = slot('s-1');
  remote.machineEnv!.METAMASK_SKILLS_DIR = '/only/on/the/node';
  const resolved = await resolveSkillsSourceOverrideForPlacement(
    { ref: 'main' },
    { project: 'p', slotVars: remote },
  );
  t.after(() => removeProtectedSkillsSnapshot(resolved.resolvedPath));
  assert.equal(resolved.resolvedSha, override.resolvedSha);
});
