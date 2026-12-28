/** Source and target home selection, and the empty source home a rename leaves behind. */
import { readFile, realpath, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';

import type { GatewayFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { expandHome } from '@farmslot/protocol/node/farmslot-home';

import {
  children,
  createDirectory,
  createExclusive,
  hasCode,
  info,
  syncDirectory,
  within,
} from './paths-migrate-io.js';
import type { MoveIndex } from './paths-migrate-links.js';
import type { MigrationOptions, MigrationPlan } from './paths-migrate-plan.js';
import { json, record } from './paths-migrate-rewrite.js';

export interface MigrationHomes {
  sourceHome: string;
  targetHome: string;
}
export interface SourceDirectory {
  path: string;
  mode: number;
}

export function resolveHomes(options: MigrationOptions): MigrationHomes {
  if (
    [options.home, options.data, options.targetHome].some(
      (value) => value !== undefined && !value.trim(),
    )
  )
    throw new Error('Migration home, target home and data root must be nonempty');
  const sourceHome = path.resolve(expandHome(options.home));
  const targetHome = path.resolve(expandHome(options.targetHome ?? options.home));
  if (
    sourceHome !== targetHome &&
    (within(sourceHome, targetHome) || within(targetHome, sourceHome))
  )
    throw new Error(`Source and target homes overlap: ${sourceHome} and ${targetHome}`);
  return { sourceHome, targetHome };
}

/** Absent, empty, or holding only the journals that earlier rolled-back migrations keep. */
export async function emptyTarget(targetHome: string): Promise<boolean> {
  const target = await info(targetHome);
  if (!target) return true;
  if (!target.isDirectory()) return false;
  const backups = path.join(targetHome, 'backups');
  if ((await children(targetHome)).some((file) => file !== backups)) return false;
  // The caller refuses an unfinished journal here before planning.
  return (await children(backups)).every((file) => /^migrate[-.]/.test(path.basename(file)));
}

/** The installed CLI is itself a checkout; without a selection its own tree would be migrated. */
export async function farmRootConflict(
  options: MigrationOptions,
  legacy: GatewayFarmPaths,
  next: GatewayFarmPaths,
): Promise<string | undefined> {
  if (options.checkoutRoot || (options.env ?? process.env).FARMSLOT_ROOT?.trim()) return undefined;
  const real = async (file: string) => ((await info(file)) ? realpath(file) : file);
  const farmRoot = await real(legacy.code.checkout);
  for (const install of [legacy.code.cli, next.code.cli])
    if (within(await real(install), farmRoot))
      return `Farm root is the installed CLI, not the farm checkout: ${legacy.code.checkout}. Pass --root <checkout> or set FARMSLOT_ROOT.`;
  return undefined;
}

/**
 * Loose JSON files of a home being renamed that name it. In place they need no rewrite, so the
 * ownership allowlist omits them. A file without the home's path stays opaque.
 */
export async function looseHomeDocuments(home: string): Promise<string[]> {
  const result: string[] = [];
  for (const directory of [home, path.join(home, 'config')])
    for (const file of await children(directory)) {
      if (!file.endsWith('.json') || !(await info(file))?.isFile()) continue;
      const raw = await readFile(file);
      if ([home, `~/${path.relative(expandHome('~'), home)}`].some((name) => raw.includes(name)))
        result.push(file);
    }
  return result;
}

/** What the planned moves leave in the source home: directories to remove, or unowned files. */
export async function sourceRemainder(
  home: string,
  moves: MoveIndex,
  stays: string[],
): Promise<{ directories: SourceDirectory[]; conflicts: string[] }> {
  const directories: SourceDirectory[] = [];
  const conflicts: string[] = [];
  // True when something below `file` stays, so the directory itself does too.
  const visit = async (file: string): Promise<boolean> => {
    if (moves.fromSource(file)) return false;
    if (stays.some((root) => within(root, file))) return true;
    const value = await info(file);
    if (!value?.isDirectory()) {
      conflicts.push(`Source home entry has no destination: ${file}`);
      return false;
    }
    const position = directories.length;
    directories.push({ path: file, mode: value.mode & 0o777 });
    let retained = false;
    for (const child of await children(file)) retained = (await visit(child)) || retained;
    if (retained) directories.splice(position, 1);
    return retained;
  };
  await visit(home);
  return { directories, conflicts };
}

/** Create the target home with the source's permissions; it receives the same credentials. */
export async function createTargetHome(plan: MigrationPlan): Promise<void> {
  const source = await info(plan.sourceHome);
  if (source) await createDirectory(plan.targetHome, source.mode & 0o777);
}

const claimFile = (home: string) => path.join(home, '.paths-migrate.json');

interface SourceClaim {
  targetHome: string;
  journal: string;
}
/** The unfinished migration that owns `home`, if any. */
export async function sourceClaim(home: string): Promise<SourceClaim | undefined> {
  const file = claimFile(home);
  if (!(await info(file))) return undefined;
  const claim = await json(file);
  if (!record(claim) || typeof claim.targetHome !== 'string' || typeof claim.journal !== 'string')
    throw new Error(`Invalid migration claim: ${file}`);
  return { targetHome: claim.targetHome, journal: claim.journal };
}
/**
 * Own the source home until the migration completes or is rolled back. Each target home has its
 * own lock, so only this stops two migrations from moving one source to different places.
 */
export async function claimSource(plan: MigrationPlan): Promise<void> {
  const { sourceHome, targetHome, journal, id } = plan;
  if (await createExclusive(claimFile(sourceHome), JSON.stringify({ targetHome, journal }), id))
    return;
  const claim = await sourceClaim(sourceHome);
  if (claim?.journal !== journal)
    throw new Error(`Source home is owned by another migration: ${claim?.journal ?? sourceHome}`);
}
/** A completed or interrupted rename has removed these; moves back need them. */
export async function restoreSourceDirectories(plan: MigrationPlan): Promise<void> {
  for (const directory of plan.sourceDirs) await createDirectory(directory.path, directory.mode);
}
export async function releaseSource(plan: MigrationPlan): Promise<void> {
  await rm(claimFile(plan.sourceHome), { force: true });
  // The journal may be on another volume: its final status must not outlive a lost removal.
  await syncDirectory(plan.sourceHome);
}
/** A plan made before its claim may describe files another migration has since moved. */
export async function assertPlanCurrent(plan: MigrationPlan): Promise<void> {
  for (const step of plan.steps)
    if (step.kind === 'move' && !(await info(step.source)))
      throw new Error(`Source home changed after planning; run again: ${step.source}`);
}
/** Remove directories the rename emptied. One that gained a file since planning stays. */
export async function removeSourceDirectories(plan: MigrationPlan): Promise<void> {
  for (const directory of [...plan.sourceDirs].reverse())
    try {
      await rmdir(directory.path);
    } catch (error) {
      if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].some((code) => hasCode(error, code))) throw error;
    }
}
