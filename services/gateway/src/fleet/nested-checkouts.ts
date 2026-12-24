/**
 * Git checkouts nested in a slot's repository. Whatever needs their place moves them aside on the
 * slot host, into `$HOME/slot-retained/<slot>/`, and never deletes them (F310).
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { withFarmGitConfig } from '../core/farm-git.js';
import { execOnSlot, type SlotVars } from '../core/index.js';
import { shellQuote } from '../core/tmux.js';

import { checkoutMoveCommand } from './nested-checkout-move.js';

/**
 * Directories an install or build recreates. The archive lists them instead of packing them:
 * macpro-audiolab-4's task held a worker's 14 GB baseline checkout, mostly node_modules and
 * Android builds, and packing it outlasted the 120 s tar budget (F310).
 */
const REBUILDABLE_DIR_NAMES = ['node_modules', 'Pods', '.gradle', '.cxx'];
const REBUILDABLE_DIR_PATHS = ['*/android/build', '*/android/*/build', '*/ios/build'];

export interface SkippedScaffolding {
  path: string;
  kind: 'checkout' | 'rebuildable';
  sizeBytes: number | null;
  /** Checkouts only: where the release moved it on the slot host. */
  retainedAt?: string;
  linkedWorktree?: boolean;
  /** Checkouts only: the repository whose objects and refs this checkout uses. */
  commonDir?: string;
  /** A clone's registered linked worktrees, by absolute path before the move. */
  worktrees?: string[];
  /** A submodule, a worktree that holds some, or no repository: a move would break it. */
  unmovable?: true;
  /** Checkouts only: where the directory really is, and which directory that was. */
  realpath?: string;
  inode?: string;
  dirtyFiles?: number;
  stashes?: number;
  remote?: string;
  head?: string;
}

interface ScaffoldingInventory {
  skipped: SkippedScaffolding[];
  /** Null when no checkout exists. */
  retainedRoot: string | null;
  repoRealpath: string;
}

/**
 * Nested Git checkouts and rebuildable directories under the released task roots. A checkout is
 * never deleted: a clean, pushed one still held stashes in its common repository and gigabytes
 * of ignored prebuilt libraries on audiolab-4, so the release moves it aside on the slot host.
 * Throws when a checkout would cross a volume.
 */
export async function inventoryRebuildableScaffolding(
  vars: SlotVars,
  taskRoots: string[],
  retainedBase: string | undefined,
): Promise<ScaffoldingInventory> {
  if (!taskRoots.length) return { skipped: [], retainedRoot: null, repoRealpath: '' };
  const names = REBUILDABLE_DIR_NAMES.map((name) => `-name ${shellQuote(name)}`).join(' -o ');
  const paths = REBUILDABLE_DIR_PATHS.map((glob) => `-path ${shellQuote(glob)}`).join(' -o ');
  return inventoryDirectories(
    vars,
    [
      `for root in ${taskRoots.map(shellQuote).join(' ')}; do`,
      '  [ -d "$root" ] || continue',
      `  find "$root" -mindepth 1 -path "$root/artifacts" -prune -o -type d \\( ${names} -o ${paths} \\) -print -prune -o -type d -exec test -e '{}/.git' \\; -print -prune 2>/dev/null`,
      'done',
    ].join('\n'),
    retainedBase,
  );
}

/** Describes each checkout-relative directory that `listing` prints, one per line. */
async function inventoryDirectories(
  vars: SlotVars,
  listing: string,
  retainedBase: string | undefined,
): Promise<ScaffoldingInventory> {
  const script = [
    `cd ${shellQuote(vars.remoteRepo)} || exit 1`,
    `{ ${listing}`,
    '} | while IFS= read -r dir; do',
    // Nothing outside the repository is inspected, let alone moved.
    '  real="$(cd "$dir" 2>/dev/null && pwd -P)"; case "$real/" in "$(pwd -P)"/*) ;; *) printf "X\\t%s\\n" "$dir"; continue ;; esac',
    '  size="$(du -sk "$dir" 2>/dev/null | cut -f1)"',
    '  if [ ! -e "$dir/.git" ]; then printf "R\\t%s\\t%s\\n" "$dir" "$size"; continue; fi',
    '  linked=0; [ -f "$dir/.git" ] && linked=1',
    '  dirty="$(git -C "$dir" status --porcelain --untracked-files=all --ignore-submodules=none 2>/dev/null | wc -l | tr -d " ")"',
    '  stashes="$(git -C "$dir" stash list 2>/dev/null | wc -l | tr -d " ")"',
    '  common="$(cd "$dir" && cd "$(git rev-parse --git-common-dir)" 2>/dev/null && pwd -P)"',
    // A linked worktree's Git directory names its repository; a submodule's does not. Git itself
    // refuses to move a worktree with submodules.
    '  movable=1; [ "$linked" = 0 ] || { own="$(git -C "$dir" rev-parse --absolute-git-dir 2>/dev/null)"; [ -f "$own/commondir" ] && [ ! -e "$own/modules" ]; } || movable=0',
    '  printf "C\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$dir" "$size" "$linked" "$dirty" "$stashes" "$(git -C "$dir" remote get-url origin 2>/dev/null)" "$(git -C "$dir" rev-parse HEAD 2>/dev/null)" "$(df -P "$dir" | awk \'NR==2{print $1}\')" "$common" "$movable" "$real" "$(ls -di "$dir" | awk \'{print $1}\')"',
    '  [ "$linked" = 1 ] || git -C "$dir" worktree list --porcelain 2>/dev/null | sed -n "s/^worktree //p" | while IFS= read -r tree; do printf "W\\t%s\\t%s\\n" "$dir" "$(cd "$tree" 2>/dev/null && pwd -P || printf %s "$tree")"; done',
    'done',
    `base=${retainedBase ? shellQuote(retainedBase) : '"$HOME/slot-retained"'}`,
    // An existing retention directory may be a link or mount onto another volume.
    'probe="$base"; [ -e "$probe" ] || probe="$(dirname "$base")"',
    'printf "V\\t%s\\t%s\\t%s\\n" "$(pwd -P)" "$(df -P "$probe" | awk \'NR==2{print $1}\')" "$base"',
  ].join('\n');
  const result = await execOnSlot(vars, withFarmGitConfig(script), { timeout: 120_000 });
  if (result.exitCode !== 0) throw new Error(`Cannot inventory scaffolding: ${result.stderr}`);
  const { skipped, devices, volume } = readInventory(result.stdout);
  const [repoRealpath, baseDevice, base] = volume;
  if (!devices.size) return { skipped, retainedRoot: null, repoRealpath: repoRealpath ?? '' };
  // A move across volumes would copy and delete gigabytes instead of renaming them.
  const crossing = [...devices].find(([, device]) => !device || device !== baseDevice);
  if (!repoRealpath || !base || !baseDevice || crossing)
    throw new Error(
      `Nested checkouts cannot be moved aside: ${base || 'the retention directory'} is not on the volume of ${crossing?.[0] ?? 'the slot repository'}`,
    );
  return { skipped, retainedRoot: path.posix.join(base, vars.slotId), repoRealpath };
}

function readInventory(stdout: string) {
  const skipped: SkippedScaffolding[] = [];
  const devices = new Map<string, string>();
  let volume: string[] = [];
  for (const line of stdout.split('\n')) {
    const [kind, ...fields] = line.split('\t');
    const [dir, size] = fields;
    if (kind === 'V') volume = fields;
    else if (kind === 'X')
      throw new Error(`Refusing to inspect ${dir}: it is missing or resolves outside the checkout`);
    else if (kind === 'W') {
      const checkout = skipped.find((entry) => entry.path === dir);
      if (checkout && fields[1]) (checkout.worktrees ??= []).push(fields[1]);
    } else if (dir && kind === 'R')
      skipped.push({ path: dir, kind: 'rebuildable', sizeBytes: kilobytes(size) });
    else if (dir && kind === 'C') {
      devices.set(dir, fields[7] ?? '');
      skipped.push(readCheckout(dir, fields));
    }
  }
  return { skipped, devices, volume };
}

function kilobytes(size: string | undefined): number | null {
  return /^\d+$/.test(size ?? '') ? Number(size) * 1024 : null;
}

function readCheckout(dir: string, fields: string[]): SkippedScaffolding {
  const [, size, linked, dirty, stashes, remote, head, , commonDir, movable, realpath, inode] =
    fields;
  return {
    path: dir,
    kind: 'checkout',
    sizeBytes: kilobytes(size),
    linkedWorktree: linked === '1',
    ...(commonDir ? { commonDir } : {}),
    dirtyFiles: Number(dirty) || 0,
    stashes: Number(stashes) || 0,
    ...(remote ? { remote } : {}),
    ...(head ? { head } : {}),
    ...(movable === '0' ? { unmovable: true } : {}),
    ...(realpath ? { realpath } : {}),
    ...(inode ? { inode } : {}),
  };
}

/**
 * Move nested checkouts into the slot's retention directory, all or none, and repair their
 * worktree links from the repository that owns them: a clone names all of its worktrees, those
 * that moved too at their new paths; a repository that stayed names the worktree that moved.
 * `manifest` is written beside them before anything moves.
 */
export async function retainNestedCheckouts(
  vars: SlotVars,
  checkouts: SkippedScaffolding[],
  retainedDir: string,
  repoRealpath: string,
  manifest?: object,
): Promise<void> {
  const fixed = checkouts.find((entry) => entry.unmovable);
  if (fixed)
    throw new Error(
      `Refusing to move ${fixed.path}: it is a submodule, holds submodules of a linked worktree, or has no repository, and a move would break it`,
    );
  const moved = checkouts.map((entry) => {
    const from = entry.realpath ?? path.posix.join(repoRealpath, entry.path);
    return { entry, from, to: path.posix.join(retainedDir, entry.path) };
  });
  const relocate = (target: string) => {
    const owner = moved.find(({ from }) => target === from || target.startsWith(`${from}/`));
    return owner && `${owner.to}${target.slice(owner.from.length)}`;
  };
  const undo = moved.flatMap(({ entry, from }) => {
    const { commonDir } = entry;
    if (!entry.linkedWorktree)
      return [{ at: from, trees: (entry.worktrees ?? []).filter((tree) => tree !== from) }];
    // Its repository moves too, so that clone's repair covers it.
    return commonDir && !relocate(commonDir) ? [{ at: commonDir, trees: [from] }] : [];
  });
  const repairs = undo.map(({ at, trees }) => ({
    at: relocate(at) ?? at,
    trees: trees.map((tree) => relocate(tree) ?? tree),
  }));
  const command = checkoutMoveCommand({
    repo: repoRealpath,
    retainedDir,
    moves: moved.map(({ entry, from }) => ({
      from: path.posix.relative(repoRealpath, from),
      path: entry.path,
      to: entry.path,
      inode: entry.inode ?? '',
    })),
    repairs,
    undo,
    ...(manifest ? { manifest } : {}),
  });
  const result = await execOnSlot(vars, withFarmGitConfig(command), {
    timeout: 120_000,
    noRetry: true,
  });
  if (result.exitCode !== 0)
    throw new Error(`Cannot move nested checkouts aside: ${result.stderr}`);
}

/**
 * Move named checkouts nested anywhere in the slot repository aside, all or none. Refuses a path
 * that is not a plain directory of the repository, a submodule, and a move across volumes.
 */
export async function retainWorkspaceCheckouts(
  vars: SlotVars,
  paths: readonly string[],
  context: { reason: string; runId?: string },
  retainedBase?: string,
): Promise<Array<{ path: string; retainedAt: string }>> {
  for (const relative of paths)
    if (
      !relative ||
      path.posix.isAbsolute(relative) ||
      path.posix.normalize(relative) !== relative ||
      relative.split('/').some((part) => part === '..' || part === '.' || part === '.git') ||
      /[\r\n\t\0]/.test(relative)
    )
      throw new Error(`Refusing to move ${JSON.stringify(relative)}: not a path in the checkout`);
  const { skipped, retainedRoot, repoRealpath } = await inventoryDirectories(
    vars,
    `printf '%s\\n' ${paths.map(shellQuote).join(' ')}`,
    retainedBase,
  );
  for (const relative of paths) {
    const entry = skipped.find((candidate) => candidate.path === relative);
    if (entry?.kind !== 'checkout')
      throw new Error(`Refusing to move ${relative}: it is not a Git checkout`);
    if (entry.realpath !== path.posix.join(repoRealpath, relative))
      throw new Error(
        `Refusing to move ${relative}: it resolves outside its place in the checkout`,
      );
  }
  if (!retainedRoot) throw new Error('No nested checkout was found to move aside');
  const retainedDir = path.posix.join(retainedRoot, randomUUID());
  const retained = skipped.map((entry) => ({
    ...entry,
    retainedAt: path.posix.join(retainedDir, entry.path),
  }));
  await retainNestedCheckouts(vars, retained, retainedDir, repoRealpath, {
    slotId: vars.slotId,
    ...context,
    repo: repoRealpath,
    at: new Date().toISOString(),
    checkouts: retained,
  });
  return retained.map(({ path: relative, retainedAt }) => ({ path: relative, retainedAt }));
}

/**
 * What a slot's retention directory holds, for fleet status. Measured after every release
 * attempt and every prepare that moved a checkout, so a failed release or an operator's cleanup still shows the current totals.
 */
export async function measureSlotRetention(
  vars: SlotVars,
  retainedBase?: string,
): Promise<{ items: number; bytes: number } | null> {
  const base = retainedBase ? shellQuote(retainedBase) : '"$HOME/slot-retained"';
  const root = `${base}/${shellQuote(vars.slotId)}`;
  const result = await execOnSlot(
    vars,
    `[ -d ${root} ] || exit 0; printf '%s\\t%s\\n' "$(cat ${root}/*/RETAINED.tsv 2>/dev/null | wc -l | tr -d ' ')" "$(du -sk ${root} | cut -f1)"`,
    { timeout: 60_000 },
  );
  if (result.exitCode !== 0) throw new Error(`Cannot measure retained checkouts: ${result.stderr}`);
  const [items, kb] = result.stdout.trim().split('\t');
  return Number(items) > 0 ? { items: Number(items), bytes: (Number(kb) || 0) * 1024 } : null;
}
