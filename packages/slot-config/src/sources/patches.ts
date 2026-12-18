import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { sourcePatchSha256, validateSourcePatch } from '@farmslot/protocol';

import type { SourceGitStore } from './git.js';

/**
 * Content-addressed, read-only local patch snapshots (ADR-069 Amendment 2). A snapshot is
 * `<dir>/<patchSha256>.patch` with mode 0444; every read re-verifies its digest.
 */
export class SourcePatchSnapshots {
  constructor(readonly dir: string) {}

  file(patchSha256: string): string {
    if (!/^[0-9a-f]{64}$/.test(patchSha256)) throw new Error('Invalid local patch digest');
    return path.join(this.dir, `${patchSha256}.patch`);
  }

  /** Validate and persist atomically. An existing snapshot must verify, never be replaced. */
  async seal(content: string, patchSha256: string): Promise<void> {
    const errors = await validateSourcePatch(content, patchSha256);
    if (errors.length) throw new Error(errors.join(' '));
    const target = this.file(patchSha256);
    try {
      await this.read(patchSha256);
      return;
    } catch (error) {
      // Only an absent snapshot may be written; a tampered one stays refused.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await mkdir(this.dir, { recursive: true });
    const temporary = `${target}.${randomUUID()}.tmp`;
    await writeFile(temporary, content, { flag: 'wx', mode: 0o444 });
    await chmod(temporary, 0o444);
    await rename(temporary, target);
  }

  async read(patchSha256: string): Promise<string> {
    const file = this.file(patchSha256);
    const info = await lstat(file);
    if (!info.isFile() || (info.mode & 0o777) !== 0o444)
      throw new Error(`Local patch snapshot is not a sealed read-only file: ${patchSha256}`);
    const content = await readFile(file, 'utf8');
    if ((await sourcePatchSha256(content)) !== patchSha256)
      throw new Error(`Local patch snapshot drift: ${patchSha256}`);
    return content;
  }
}

/**
 * Export `baseCommit` into `tree` and apply the verified patch. `git apply --check` runs first,
 * so a patch that does not apply cleanly leaves no partially patched tree behind.
 */
export async function applySourcePatch(
  git: SourceGitStore,
  repo: string,
  baseCommit: string,
  objectFormat: 'sha1' | 'sha256',
  content: string,
  tree: string,
): Promise<void> {
  const base = await git.retain(repo, baseCommit, objectFormat);
  await git.export(repo, base, tree);
  const input = Buffer.from(content, 'utf8');
  const apply = (args: string[]) =>
    git.command('git', ['-c', 'core.hooksPath=/dev/null', '-C', tree, 'apply', ...args], input);
  try {
    await apply(['--check', '--whitespace=nowarn', '-']);
    await apply(['--whitespace=nowarn', '-']);
  } catch (error) {
    throw new Error(`Local patch does not apply to ${baseCommit}: ${(error as Error).message}`, {
      cause: error,
    });
  }
}

/** Tree digest of base plus patch, computed in a disposable directory. */
export async function sourcePatchedTreeDigest(
  git: SourceGitStore,
  repo: string,
  baseCommit: string,
  objectFormat: 'sha1' | 'sha256',
  content: string,
  identity: (root: string, format: 'sha1' | 'sha256') => Promise<string>,
): Promise<string> {
  const staging = await mkdtemp(path.join(os.tmpdir(), 'farm-source-patch-'));
  try {
    const tree = path.join(staging, 'tree');
    await mkdir(tree);
    await applySourcePatch(git, repo, baseCommit, objectFormat, content, tree);
    return await identity(tree, objectFormat);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/**
 * The paths and structural operations Git itself parses from a patch (`git apply --numstat` and
 * `--summary`, outside any repository). Header text such as `diff -u` timestamps never decides
 * which file a patch touches.
 */
export async function sourcePatchChanges(
  git: SourceGitStore,
  content: string,
): Promise<{ paths: string[]; operations: string[] }> {
  const input = Buffer.from(content, 'utf8');
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'farm-source-patch-parse-'));
  try {
    const apply = (args: string[]) =>
      git.command(
        'git',
        ['-c', 'core.hooksPath=/dev/null', '-C', scratch, 'apply', ...args],
        input,
      );
    const numstat = (await apply(['--numstat', '-z', '-'])).toString('utf8');
    const paths = numstat
      .split('\0')
      .map((token) => token.replace(/^(?:\d+|-)\t(?:\d+|-)\t/, ''))
      .filter(Boolean);
    const operations = (await apply(['--summary', '-']))
      .toString('utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    return { paths, operations };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
