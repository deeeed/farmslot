import { createReadStream } from 'node:fs';
import {
  chmod,
  open,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  rmdir,
  symlink,
} from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { forgetFarmInstanceMarkers } from '@farmslot/protocol/node/farm-paths';
import { expandHome } from '@farmslot/protocol/node/farmslot-home';

import {
  assertPlanCurrent,
  claimSource,
  createTargetHome,
  type MigrationHomes,
  releaseSource,
  removeSourceDirectories,
  resolveHomes,
  restoreSourceDirectories,
  sourceClaim,
} from './paths-migrate-home.js';
import {
  assertIdentity,
  assertUnredirected,
  atomicFile,
  type ContentIdentity,
  copyTree,
  createDirectory,
  fileIdentity,
  hasCode,
  info,
  removeVerifiedSource,
  syncDirectory,
  verified,
} from './paths-migrate-io.js';
import { journalStamp, latestJournal, MigrationJournal } from './paths-migrate-journal.js';
import {
  assertMigratedLinks,
  movedInventory,
  MoveIndex,
  rootAndLinks,
} from './paths-migrate-links.js';
import { assertOffline } from './paths-migrate-offline.js';
import {
  type MigrationOptions,
  type MigrationPlan,
  type MigrationStep,
  type MoveStep,
  planMigration,
} from './paths-migrate-plan.js';
import { json, record, renderWrite, translate } from './paths-migrate-rewrite.js';
import { assertFreeSpace } from './paths-migrate-space.js';

export type { MigrationOptions, MigrationPlan } from './paths-migrate-plan.js';
export { planMigration } from './paths-migrate-plan.js';
export interface MigrationHooks {
  /** Fault injection at persisted boundaries; production callers do not supply hooks. */
  checkpoint?(plan: MigrationPlan, step: number): Promise<void>;
  availableBytes?(directory: string): Promise<number>;
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (hasCode(error, 'ESRCH')) return false;
    throw error;
  }
}
/** Names only: retention staging is visible without reading any file. */
async function assertNoRetention(root: string): Promise<void> {
  const pending = (await info(root))?.isDirectory() ? [root] : [];
  for (let directory = pending.pop(); directory; directory = pending.pop())
    for (const child of await readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, child.name);
      if (child.name.startsWith('.retention-'))
        throw new Error(`Staged bundle retention entry: ${file}`);
      if (child.isDirectory()) pending.push(file);
    }
}
async function assertSafe(
  plan: MigrationPlan,
  mode: 'apply' | 'rollback',
  env: NodeJS.ProcessEnv,
  hooks: MigrationHooks,
): Promise<void> {
  if (plan.conflicts.length) throw new Error(`Migration conflicts:\n${plan.conflicts.join('\n')}`);
  await assertOffline(plan, env);
  await assertMigratedLinks(new MoveIndex(plan), plan.sourceHome);
  const unredirected = new Set<string>();
  for (const mapping of plan.mappings) {
    await assertUnredirected(mapping.source, unredirected);
    await assertUnredirected(mapping.target, unredirected);
  }
  for (const step of plan.steps) {
    if (step.kind === 'symlink') {
      const expected = step.status === 'done' ? step.body : step.before;
      const interrupted =
        step.status === 'running' || (plan.status === 'rolling-back' && step.status === 'done');
      await assertLink(step, interrupted ? [step.before, step.body] : [expected]);
    }
    await assertUnredirected(redirectable(step), unredirected);
    if (step.kind === 'move') await assertNoRetention(step.source);
  }
  for (const root of new Set([
    plan.legacy.data.runBundles,
    translate(plan.legacy.data.runBundles, plan.mappings),
  ]))
    await assertNoRetention(root);
  // Check each existing manifest, including an in-place destination in a merged write.
  const archiveManifests = new Set<string>();
  for (const step of plan.steps) {
    if (
      step.kind === 'move' &&
      path.dirname(step.target) === path.join(plan.journal.slice(0, -5), 'archive-manifests')
    )
      archiveManifests.add(step.source);
    if (step.kind === 'write' && path.basename(step.target) === 'manifest.json')
      archiveManifests.add(step.target);
  }
  for (const file of archiveManifests)
    if (await info(file)) {
      const value = await json(file);
      if (record(value) && Array.isArray(value.entries))
        for (const entry of value.entries)
          if (
            record(entry) &&
            (entry.state === 'staged' ||
              (typeof entry.staged === 'string' && (await info(entry.staged))))
          )
            throw new Error(`Staged storage-archive entry: ${file}`);
    }
  await assertFreeSpace(plan, mode, hooks.availableBytes);
}
/** The path of a step that must not be reached through a symlink; its own link is allowed. */
function redirectable(step: MigrationStep): string {
  return step.kind === 'symlink' || (step.kind === 'move' && step.expected['']?.kind === 'link')
    ? path.dirname(step.target)
    : step.target;
}
/** One apply or rollback in progress. */
interface Migration {
  plan: MigrationPlan;
  journal: MigrationJournal;
  index: MoveIndex;
}
async function ensureDirectory(migration: Migration, directory: string): Promise<void> {
  if (await info(directory)) {
    await assertUnredirected(directory);
    return;
  }
  await ensureDirectory(migration, path.dirname(directory));
  if (!migration.plan.createdDirs.includes(directory))
    await migration.journal.record({ event: 'directory', path: directory });
  await createDirectory(directory);
}
/** A rename keeps the tree itself, so only its root and rewritten links are checked. */
async function assertRoot(file: string, step: MoveStep): Promise<void> {
  const value = await info(file);
  const expected = step.expected[''];
  const same =
    expected?.kind === 'link'
      ? value?.isSymbolicLink() && (await readlink(file)) === expected.digest
      : expected?.kind === 'directory'
        ? value?.isDirectory()
        : value && !value.isDirectory() && !value.isSymbolicLink();
  if (!same) throw new Error(`Migration root changed: ${file}`);
}
/** Point the moved tree's absolute links at its new location, or back at the original one. */
async function relink(migration: Migration, step: MoveStep, rollback = false): Promise<void> {
  for (const [relative, body] of Object.entries(step.relinks ?? {})) {
    const target = path.join(step.target, relative);
    const before = step.expected[relative].digest;
    if (rollback) {
      // Changed or deleted since the migration: it goes back as it is, like the files around it.
      const current = (await info(target))?.isSymbolicLink() ? await readlink(target) : undefined;
      if (current !== before && current !== body) continue;
    }
    // The recorded mode is set again even when a killed run left the directory writable.
    const parent = path.dirname(target);
    const sealed = step.expected[path.relative(step.target, parent)];
    if (sealed) await chmod(parent, sealed.mode | 0o200);
    const link = { kind: 'symlink' as const, target, before, body, rewrites: [] };
    await symlinkStep(migration.plan, link, rollback);
    if (sealed) await chmod(parent, sealed.mode);
  }
}
async function renameStep(migration: Migration, step: MoveStep): Promise<void> {
  const source = await info(step.source);
  const target = await info(step.target);
  if (source && target) throw new Error(`Migration target exists with source: ${step.target}`);
  if (!source && !target) throw new Error(`Migration source and target missing: ${step.source}`);
  await assertRoot(source ? step.source : step.target, step);
  if (source) {
    // The plan checked these links; a resumed migration may find others.
    if (!isDeepStrictEqual(await rootAndLinks(step.source), step.expected))
      throw new Error(`Migration links changed: ${step.source}`);
    await rename(step.source, step.target);
    await syncDirectory(path.dirname(step.source));
    await syncDirectory(path.dirname(step.target));
  }
  await relink(migration, step);
}
async function undoRename(migration: Migration, step: MoveStep): Promise<void> {
  if (await info(step.target)) {
    if (await info(step.source)) throw new Error(`Rollback source exists: ${step.source}`);
    await assertRoot(step.target, step);
    await relink(migration, step, true);
    await createDirectory(path.dirname(step.source));
    await rename(step.target, step.source);
  }
  await syncDirectory(path.dirname(step.source));
  if (await info(path.dirname(step.target))) await syncDirectory(path.dirname(step.target));
}
async function moveStep(migration: Migration, step: MoveStep, index: number): Promise<void> {
  const { plan, journal } = migration;
  await ensureDirectory(migration, path.dirname(step.target));
  if (step.linksOnly) return renameStep(migration, step);
  const source = await info(step.source);
  const target = await info(step.target);
  const destination = await movedInventory(step, migration.index);
  if (target) {
    await assertIdentity(step.target, destination);
    if (source) {
      if (step.method !== 'copy' || step.phase !== 'copy-verified')
        throw new Error(`Migration target exists with source: ${step.target}`);
      await removeVerifiedSource(step.source, step.target, step.expected, destination);
    }
    return;
  }
  if (!source) throw new Error(`Migration source and target missing: ${step.source}`);
  await assertIdentity(step.source, step.expected);
  if (step.method === 'rename') {
    await rename(step.source, step.target);
    await syncDirectory(path.dirname(step.source));
    await syncDirectory(path.dirname(step.target));
  } else {
    const partial = `${step.target}.migrate-${plan.id}.partial`;
    await assertUnredirected(partial);
    await copyTree(step.source, partial, destination);
    await assertIdentity(partial, destination);
    await assertIdentity(step.source, step.expected);
    await journal.record({ event: 'step', index, state: { phase: 'copy-verified' } });
    await rename(partial, step.target);
    await syncDirectory(path.dirname(step.target));
    await removeVerifiedSource(step.source, step.target, step.expected, destination);
  }
}
async function assertLink(
  step: Extract<MigrationStep, { kind: 'symlink' }>,
  expected: string[],
): Promise<string> {
  await assertUnredirected(path.dirname(step.target));
  if (!(await info(step.target))?.isSymbolicLink())
    throw new Error(`Migration link changed: ${step.target}`);
  const current = await readlink(step.target);
  if (!expected.includes(current)) throw new Error(`Migration link changed: ${step.target}`);
  return current;
}
async function symlinkStep(
  plan: MigrationPlan,
  step: Extract<MigrationStep, { kind: 'symlink' }>,
  rollback = false,
): Promise<void> {
  const current = await assertLink(step, [step.before, step.body]);
  const desired = rollback ? step.before : step.body;
  const temporary = `${step.target}.migrate-${plan.id}.partial`;
  if (await info(temporary)) {
    if (
      !(await info(temporary))?.isSymbolicLink() ||
      ![step.before, step.body].includes(await readlink(temporary))
    )
      throw new Error(`Migration link changed: ${temporary}`);
    await rm(temporary);
  }
  if (current === desired) return;
  await symlink(desired, temporary);
  await assertLink(step, [current]);
  await rename(temporary, step.target);
  await syncDirectory(path.dirname(step.target));
}
const same = (left: ContentIdentity, right: ContentIdentity) => left.digest === right.digest;

/** Remove what a killed rewrite left beside its target, inside a tree whose contents are verified. */
async function clearPartial(plan: MigrationPlan, step: MigrationStep): Promise<string> {
  const temporary = `${step.target}.migrate-${plan.id}.partial`;
  await rm(temporary, { force: true });
  return temporary;
}
async function writeStep(
  migration: Migration,
  step: Extract<MigrationStep, { kind: 'write' }>,
  index: number,
): Promise<void> {
  const { plan, journal } = migration;
  await ensureDirectory(migration, path.dirname(step.target));
  const temporary = await clearPartial(plan, step);
  const current = (await info(step.target)) ? await fileIdentity(step.target) : undefined;
  if (current && same(current, step.after)) return;
  if (current && (!step.before || !same(current, step.before)))
    throw new Error(`Rewrite target changed: ${step.target}`);
  if (!current && step.before) throw new Error(`Rewrite target missing: ${step.target}`);
  if (step.before && !step.backup) {
    const backup = path.join(plan.journal.slice(0, -5), 'rewrites', `${index}.before`);
    await ensureDirectory(migration, path.dirname(backup));
    const original = verified(createReadStream(step.target), step.before, step.target);
    await atomicFile(backup, original, step.mode);
    await journal.record({ event: 'step', index, state: { backup } });
  }
  await atomicFile(
    step.target,
    verified(renderWrite(plan, step), step.after, step.target),
    step.mode,
    temporary,
  );
}
async function undoWrite(
  plan: MigrationPlan,
  step: Extract<MigrationStep, { kind: 'write' }>,
): Promise<void> {
  const temporary = await clearPartial(plan, step);
  if (!step.before) {
    if (!(await info(step.target))) return;
    if (!same(await fileIdentity(step.target), step.after))
      throw new Error(`Rollback target changed: ${step.target}`);
    await rm(step.target);
    return;
  }
  // Without a backup the step never reached its target.
  if (!step.backup) return;
  const current = await fileIdentity(step.target);
  if (same(current, step.before)) return;
  if (!same(current, step.after)) throw new Error(`Rollback rewrite changed: ${step.target}`);
  await atomicFile(
    step.target,
    verified(createReadStream(step.backup), step.before, step.backup),
    step.mode,
    temporary,
  );
}
async function undoMove(migration: Migration, step: MoveStep, index: number): Promise<void> {
  const { plan, journal } = migration;
  await assertUnredirected(
    step.expected['']?.kind === 'link' ? path.dirname(step.source) : step.source,
  );
  if (step.linksOnly) return undoRename(migration, step);
  const destination = await movedInventory(step, migration.index);
  if (await info(step.target)) {
    if (step.rollbackPhase !== 'copy-verified') await assertIdentity(step.target, destination);
    await createDirectory(path.dirname(step.source));
    if (step.method === 'rename') {
      if (await info(step.source)) throw new Error(`Rollback source exists: ${step.source}`);
      await rename(step.target, step.source);
    } else {
      if (step.rollbackPhase !== 'copy-verified') {
        // A forward copy may have been killed during source unlink. Refill its remainder.
        if (await info(step.source)) await assertIdentity(step.source, step.expected, true);
        await copyTree(step.target, step.source, step.expected);
        await assertIdentity(step.source, step.expected);
        // The restored tree must be reachable after a power failure before the copy is deleted.
        await syncDirectory(path.dirname(step.source));
        await journal.record({ event: 'step', index, state: { rollbackPhase: 'copy-verified' } });
      }
      await removeVerifiedSource(step.target, step.source, destination, step.expected);
    }
  }
  await syncDirectory(path.dirname(step.source));
  if (await info(path.dirname(step.target))) await syncDirectory(path.dirname(step.target));
  const partial = `${step.target}.migrate-${plan.id}.partial`;
  if (await info(partial)) {
    await assertIdentity(step.source, step.expected);
    await rm(partial, { recursive: true });
  }
}
async function applySteps(migration: Migration, hooks: MigrationHooks): Promise<void> {
  const { plan, journal } = migration;
  await journal.record({ event: 'status', status: 'applying' });
  for (const [index, step] of plan.steps.entries()) {
    if (step.status === 'done') continue;
    await journal.record({ event: 'step', index, state: { status: 'running' } });
    await hooks.checkpoint?.(plan, index);
    await assertUnredirected(redirectable(step));
    if (step.kind === 'move') await moveStep(migration, step, index);
    else if (step.kind === 'symlink') await symlinkStep(plan, step);
    else await writeStep(migration, step, index);
    await journal.record({ event: 'step', index, state: { status: 'done' } }, false);
    await hooks.checkpoint?.(plan, index);
  }
  await releaseSource(plan);
  await removeSourceDirectories(plan);
  await journal.record({ event: 'status', status: 'complete' });
}
async function rollbackSteps(migration: Migration): Promise<void> {
  const { plan, journal } = migration;
  await journal.record({ event: 'status', status: 'rolling-back' });
  await restoreSourceDirectories(plan);
  for (let index = plan.steps.length - 1; index >= 0; index--) {
    const step = plan.steps[index];
    if (!step.status || step.status === 'undone') continue;
    await assertUnredirected(redirectable(step));
    if (step.kind === 'symlink') await symlinkStep(plan, step, true);
    else if (step.kind === 'write') await undoWrite(plan, step);
    else await undoMove(migration, step, index);
    await journal.record({ event: 'step', index, state: { status: 'undone' } });
  }
  for (const directory of [...plan.createdDirs].reverse()) {
    try {
      await rmdir(directory);
    } catch (error) {
      if (!hasCode(error, 'ENOTEMPTY') && !hasCode(error, 'ENOENT')) throw error;
    }
  }
  await releaseSource(plan);
  await journal.record({ event: 'status', status: 'rolled-back' });
}

/** The journal this request continues. Refuses a home that another migration is changing. */
async function currentMigration(
  options: MigrationOptions,
  { sourceHome, targetHome }: MigrationHomes,
  mode: 'plan' | 'apply' | 'rollback',
): Promise<MigrationPlan | undefined> {
  const claimed = (await sourceClaim(sourceHome))?.targetHome;
  if (claimed && claimed !== targetHome)
    throw new Error(`Home is migrating to ${claimed}; pass --target-home ${claimed}`);
  const latest = await latestJournal(targetHome);
  if (latest?.status === 'rolled-back' && mode !== 'rollback') return undefined;
  // Rolling back needs only the home that exists now; its journal names the original.
  const undoing = mode === 'rollback' && options.targetHome === undefined;
  if (latest && latest.sourceHome !== sourceHome && !undoing)
    throw new Error(`Target home already belongs to a migration from ${latest.sourceHome}`);
  return latest;
}
export async function migratePaths(
  options: MigrationOptions,
  mode: 'plan' | 'apply' | 'rollback',
  hooks: MigrationHooks = {},
): Promise<MigrationPlan> {
  const homes = resolveHomes(options);
  await assertUnredirected(homes.sourceHome);
  await assertUnredirected(homes.targetHome);
  const stamp = await journalStamp(homes.targetHome);
  const existing = await currentMigration(options, homes, mode);
  if (existing?.status === 'rolled-back') return existing;
  if (
    existing &&
    options.data &&
    path.resolve(homes.targetHome, expandHome(options.data)) !== existing.dataRoot
  )
    throw new Error('Data root differs from the migration journal');
  if (mode === 'plan') return existing ?? planMigration(options);
  if (mode === 'rollback' && !existing)
    throw new Error(`No migration journal to roll back in ${homes.targetHome}`);
  if (!existing) await assertUnmigrated(homes);
  const plan = existing ?? (await planMigration(options));
  await assertSafe(plan, mode, options.env ?? process.env, hooks);
  await createTargetHome(plan);
  await createDirectory(path.dirname(plan.journal));
  const lock = path.join(plan.targetHome, 'backups', 'migrate.lock');
  if (!(await acquireLock(lock))) return migratePaths(options, mode, hooks);
  try {
    if ((await journalStamp(homes.targetHome)) !== stamp)
      throw new Error('Another process continued this migration; run again');
    if (mode === 'apply' && plan.status === 'rolling-back')
      throw new Error('Rollback is in progress; finish --rollback first');
    if (mode === 'apply' && plan.status === 'complete') return plan;
    const journal = await MigrationJournal.open(plan);
    try {
      await takeSource(plan, homes);
      const migration = { plan, journal, index: new MoveIndex(plan) };
      if (mode === 'apply') await applySteps(migration, hooks);
      else await rollbackSteps(migration);
    } finally {
      await journal.close();
    }
    return plan;
  } finally {
    // This process wrote or removed the instance marker: path resolution reads it again.
    forgetFarmInstanceMarkers();
    await rm(lock);
  }
}
/** Claim the source. A fresh plan that lost it leaves neither a claim nor a journal behind. */
async function takeSource(plan: MigrationPlan, homes: MigrationHomes): Promise<void> {
  const fresh = plan.status === 'planned';
  if (fresh && !(await info(plan.sourceHome))) {
    await rm(plan.journal);
    throw new Error(`Source home changed after planning; run again: ${plan.sourceHome}`);
  }
  if (!fresh) await createDirectory(plan.sourceHome, plan.sourceDirs[0]?.mode);
  let claimed = false;
  try {
    await claimSource(plan);
    claimed = true;
    if (!fresh) return;
    await assertUnmigrated(homes);
    await assertPlanCurrent(plan);
  } catch (error) {
    if (fresh && claimed) await releaseSource(plan);
    if (fresh) await rm(plan.journal);
    throw error;
  }
}
async function assertUnmigrated({ sourceHome, targetHome }: MigrationHomes): Promise<void> {
  if (await info(path.join(sourceHome, 'config/instance.json')))
    throw new Error('Layout 2 already configured without a migration journal');
  if (sourceHome === targetHome) return;
  const inPlace = await latestJournal(sourceHome);
  if (inPlace && inPlace.status !== 'rolled-back')
    throw new Error(`Source home has an unfinished migration: ${inPlace.journal}`);
}
/** False after removing a dead holder's lock: state may have changed, so the caller starts over. */
async function acquireLock(lock: string): Promise<boolean> {
  try {
    const holder = await open(lock, 'wx', 0o600);
    try {
      await holder.writeFile(String(process.pid));
      await holder.sync();
    } finally {
      await holder.close();
    }
    return true;
  } catch (error) {
    if (!hasCode(error, 'EEXIST')) throw error;
    const pid = Number(await readFile(lock, 'utf8'));
    if (!Number.isInteger(pid) || pid <= 0 || alive(pid))
      throw new Error(`Migration is locked: ${lock}`);
    await rm(lock);
    return false;
  }
}
