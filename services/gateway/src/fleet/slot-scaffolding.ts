import { randomUUID } from 'node:crypto';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { DEFAULT_TASK_DIR } from '@farmslot/protocol';
import { FARM_INSTANCE_CLAIM } from '@farmslot/protocol/node/farm-paths';
import {
  buildRecipeArtifactCommand,
  parseRecipeArtifactSnapshots,
  type RecipeArtifactOperation,
  type RecipeArtifactSnapshot,
} from '@farmslot/recipe-runner/runtime/artifact-owner';
import { parseProjectOwnedPaths } from '@farmslot/slot-config';

import { runnerRuntimeDir } from '../../../../scripts/lib/runner-runtime.cjs';
import { assertHeavyWriteRoom } from '../core/heavy-write-room.js';
import {
  execOnSlot,
  farmNodeResolveSnippet,
  type RawProjectJson,
  resolveProjectRuntimeDirName,
  resolveProjectTaskDirName,
  type SlotVars,
} from '../core/index.js';
import {
  slotCopyFile,
  slotDeletePath,
  slotFileExists,
  slotRealpath,
  slotStat,
} from '../core/slot-io.js';
import { shellQuote } from '../core/tmux.js';

import { inventoryRebuildableScaffolding, retainNestedCheckouts } from './nested-checkouts.js';
import { isWatchmanCookieEntry, WATCHMAN_COOKIE_PATTERN } from './watchman-cookies.js';

function relativeNamespace(value: string): string {
  const normalized = path.posix.normalize(value);
  if (
    path.posix.isAbsolute(value) ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized === '.git' ||
    normalized.startsWith('.git/') ||
    /[\r\n\0]/.test(value)
  ) {
    throw new Error(`Invalid slot scaffolding namespace: ${value}`);
  }
  return normalized.replace(/\/$/, '');
}

/** The released task's directories: the configured task root and the legacy default one. */
function releasedTaskRoots(projectJson: RawProjectJson, taskRelativeDir: string | null): string[] {
  if (!taskRelativeDir) return [];
  const { task } = slotScaffoldingPaths(projectJson);
  return [...new Set([task, DEFAULT_TASK_DIR])].map(
    (root) => `${root}/${relativeNamespace(taskRelativeDir)}`,
  );
}

export function slotScaffoldingPaths(projectJson: RawProjectJson) {
  const task = relativeNamespace(resolveProjectTaskDirName(projectJson));
  const configuredRuntime = resolveProjectRuntimeDirName(projectJson);
  const externalRuntime =
    path.posix.isAbsolute(configuredRuntime) ||
    configuredRuntime === '~' ||
    configuredRuntime.startsWith('~/');
  const runtime = externalRuntime ? configuredRuntime : relativeNamespace(configuredRuntime);
  const support = parseProjectOwnedPaths(projectJson.fixtures?.owned_paths);
  // Old packs keep their existing exclusions until they declare ownership.
  return {
    task,
    runtime,
    owned: [
      ...new Set([
        task,
        ...(externalRuntime ? [] : [runtime]),
        DEFAULT_TASK_DIR,
        FARM_INSTANCE_CLAIM,
        '.agent',
        '.observability',
        '.omc',
        ...(support === undefined
          ? ['.claude/CLAUDE.local.md']
          : support.map((entry) => entry.path)),
      ]),
    ],
  };
}

/** Generated untracked files are excluded; tracked edits always remain user work. */
export function hasUserSlotChanges(porcelain: string, projectJson: RawProjectJson = {}): boolean {
  const { owned } = slotScaffoldingPaths(projectJson);
  return porcelain
    .split('\0')
    .filter((entry) => entry && !isWatchmanCookieEntry(entry))
    .some(
      (entry) => !owned.some((root) => entry === `?? ${root}` || entry.startsWith(`?? ${root}/`)),
    );
}

/** Git resolves the exclude file correctly for both clones and linked worktrees. */
export async function excludeSlotScaffolding(
  vars: SlotVars,
  projectJson: RawProjectJson,
  execute = execOnSlot,
): Promise<boolean> {
  const patterns = slotScaffoldingPaths(projectJson)
    .owned.map((root) => `/${root.replace(/[\\*?\[\]]/g, '\\$&')}`)
    .concat(WATCHMAN_COOKIE_PATTERN);
  const command = `if git -C ${shellQuote(vars.remoteRepo)} rev-parse --is-inside-work-tree >/dev/null 2>&1; then
exclude=$(git -C ${shellQuote(vars.remoteRepo)} rev-parse --git-path info/exclude) || exit 1
case "$exclude" in /*) ;; *) exclude=${shellQuote(vars.remoteRepo)}/"$exclude" ;; esac
mkdir -p "$(dirname "$exclude")" && touch "$exclude" || exit 1
for pattern in ${patterns.map(shellQuote).join(' ')}; do
  grep -Fxq -- "$pattern" "$exclude" || printf '\\n%s\\n' "$pattern" >> "$exclude" || exit 1
done
printf installed
fi`;
  const result = await execute(vars, command);
  if (result.exitCode !== 0)
    throw new Error(
      `Cannot exclude slot scaffolding on ${vars.slotId}: ${result.stderr || result.stdout}`,
    );
  return result.stdout.trim() === 'installed';
}

/** One batch for literal pack paths. Git clean preserves tracked files and nested repositories. */
export function slotOwnedPathCleanupCommand(
  vars: Pick<SlotVars, 'remoteRepo'>,
  projectJson: RawProjectJson,
  retiredOnly = false,
): string | null {
  const declared = parseProjectOwnedPaths(projectJson.fixtures?.owned_paths);
  const roots =
    declared
      ?.filter((entry) => !retiredOnly || entry.state === 'retired')
      .map((entry) => entry.path) ?? [];
  if (!roots.length) return null;
  return `GIT_OPTIONAL_LOCKS=0 GIT_NO_LAZY_FETCH=1 python3 - ${shellQuote(vars.remoteRepo)} ${shellQuote(JSON.stringify(roots))} <<'FARMSLOT_OWNED_PATH_CLEANUP'
import json,os,subprocess,sys
repo,roots=sys.argv[1],json.loads(sys.argv[2])
real_repo=os.path.realpath(repo)
def git(*args):
 result=subprocess.run(['git','--literal-pathspecs','-C',repo,*args],stdout=subprocess.PIPE,stderr=subprocess.PIPE)
 if result.returncode: raise RuntimeError(result.stderr.decode(errors='replace').strip() or 'Farm-owned path cleanup failed')
 return result.stdout
def inside_parent(relative):
 parent=os.path.realpath(os.path.dirname(os.path.join(repo,relative)))
 if os.path.commonpath([real_repo,parent])!=real_repo: raise RuntimeError('Farm-owned path parent escapes checkout: '+relative)
for root in roots: inside_parent(root)
# Refuse unreadable HEAD metadata without another full workspace scan.
git('cat-file','-e','HEAD^{tree}')
def untracked():
 return [os.fsdecode(name) for name in git('ls-files','--others','-z','--',*roots).split(bytes([0])) if name]
before=untracked()
for relative in before: inside_parent(relative.rstrip('/'))
git('clean','-fdx','--',*roots)
after=untracked()
if after: raise RuntimeError('Farm-owned paths remain untracked (repository or removal refused): '+', '.join(after))
print(json.dumps(dict(removed=before)))
FARMSLOT_OWNED_PATH_CLEANUP`;
}

export async function cleanupSlotOwnedPaths(
  vars: SlotVars,
  projectJson: RawProjectJson,
  options: { retiredOnly?: boolean; beforeRemove?: () => Promise<void> } = {},
  execute = execOnSlot,
): Promise<string[]> {
  const command = slotOwnedPathCleanupCommand(vars, projectJson, options.retiredOnly);
  if (!command) return [];
  await options.beforeRemove?.();
  const result = await execute(vars, command, { cwd: '/', timeout: 30_000, noRetry: true });
  if (result.exitCode !== 0)
    throw new Error(
      `Farm-owned support cleanup failed on ${vars.slotId}: ${result.stderr || result.stdout}`,
    );
  const data: unknown = JSON.parse(result.stdout);
  if (!data || typeof data !== 'object' || !('removed' in data) || !Array.isArray(data.removed))
    throw new Error('Invalid farm-owned support cleanup result');
  const removed = data.removed.filter((name): name is string => typeof name === 'string');
  if (removed.length !== data.removed.length) throw new Error('Invalid farm-owned cleanup paths');
  return removed;
}

export interface SlotScaffoldingArchiveOptions {
  /** Private run archive, outside the task's public evidence directory. */
  destination: string;
  beforeRemove: () => Promise<void>;
  taskRelativeDir: string | null;
  /** Terminal, non-reloadable owner, rechecked by beforeRemove. Unknown owners are preserved. */
  recipeOwnerRunId?: string;
  /** Direct teardown keeps task inputs and runtime observations for its existing policy. */
  recipeArtifactsOnly?: boolean;
  /** Where nested checkouts are moved on the slot host. Default: `$HOME/slot-retained`. */
  retainedBase?: string;
  /** Largest archive the release downloads. Default: SCAFFOLDING_ARCHIVE_MAX_BYTES. */
  maxArchiveBytes?: number;
}

/**
 * A scaffolding archive holds only small text. Anything larger is refused before download:
 * audiolab-6's retried releases streamed six 6 GB archives at once into macwork's last free
 * space (F310).
 */
export const SCAFFOLDING_ARCHIVE_MAX_BYTES = 2 * 1024 ** 3;

/**
 * What a release keeps of a task and its runner observations: notes, inputs, signals, reports
 * and logs. Evidence was pulled into the artifact mirror when the run completed; binaries and
 * larger files are deleted with the task (F313).
 */
const KEPT_TEXT_NAMES = ['*.md', '*.txt', '*.json', '*.jsonl', '*.log', '*.yaml', '*.yml'];
export const SCAFFOLDING_TEXT_MAX_FILE_BYTES = 16 * 1024 ** 2;

/** Writes the NUL-separated list of kept text files under `roots`, skipping `prune` paths. */
function listKeptText(roots: string[], prune: string[], list: string): string {
  const names = KEPT_TEXT_NAMES.map((name) => `-name ${shellQuote(name)}`).join(' -o ');
  const pruned = prune.length
    ? `\\( ${prune.map((dir) => `-path ${shellQuote(dir.replace(/[\\*?\[\]]/g, '\\$&'))}`).join(' -o ')} \\) -prune -o `
    : '';
  return `find ${roots.map(shellQuote).join(' ')} ${pruned}-type f \\( ${names} \\) -size -${SCAFFOLDING_TEXT_MAX_FILE_BYTES + 1}c -print0 > ${shellQuote(list)}`;
}

/**
 * The checkout's own Node pin may name a version this host never installed (an old base's
 * `.nvmrc`), which stops an asdf shim before it runs anything. The farm's Node does not read it.
 */
function recipeArtifactCommand(vars: SlotVars, operation: RecipeArtifactOperation): string {
  return `${farmNodeResolveSnippet(vars)}\n${buildRecipeArtifactCommand(operation, '"$_fs_node"')}`;
}

const collectionsInFlight = new Set<string>();

/**
 * Move a task's nested checkouts aside without collecting its scaffolding, for releases that
 * keep the agents and still delete the task directory.
 */
export async function retainTaskCheckouts(
  vars: SlotVars,
  projectJson: RawProjectJson,
  taskRelativeDir: string,
  retainedBase?: string,
): Promise<number> {
  const { skipped, retainedRoot, repoRealpath } = await inventoryRebuildableScaffolding(
    vars,
    releasedTaskRoots(projectJson, taskRelativeDir),
    retainedBase,
  );
  const checkouts = skipped.filter((entry) => entry.kind === 'checkout');
  if (!checkouts.length || !retainedRoot) return 0;
  await retainNestedCheckouts(
    vars,
    checkouts,
    path.posix.join(retainedRoot, randomUUID()),
    repoRealpath,
  );
  return checkouts.length;
}

type ScaffoldingArchive = { directory: string; roots: number; moved: number };

/**
 * Copy all sources before removing any; leave warm runtime resources in place. One collection
 * per slot at a time: a retry loop ran several on audiolab-6 at once (F310).
 */
export async function archiveSlotScaffolding(
  vars: SlotVars,
  projectJson: RawProjectJson,
  options: SlotScaffoldingArchiveOptions,
): Promise<ScaffoldingArchive> {
  if (collectionsInFlight.has(vars.slotId))
    throw new Error(`A scaffolding collection for ${vars.slotId} is already running`);
  collectionsInFlight.add(vars.slotId);
  try {
    return await collectSlotScaffolding(vars, projectJson, options);
  } finally {
    collectionsInFlight.delete(vars.slotId);
  }
}

async function collectSlotScaffolding(
  vars: SlotVars,
  projectJson: RawProjectJson,
  options: SlotScaffoldingArchiveOptions,
): Promise<ScaffoldingArchive> {
  const { runtime } = slotScaffoldingPaths(projectJson);
  // Parked/free-slot runs can still own sibling task directories. Only the
  // released task is collected; shared task roots keep their existing retention.
  const taskRelativeDir = options.taskRelativeDir;
  const taskRoots = releasedTaskRoots(projectJson, taskRelativeDir);
  const roots = options.recipeArtifactsOnly
    ? []
    : [
        ...new Set([
          ...taskRoots,
          ...(path.posix.isAbsolute(runtime) || runtime === '~' || runtime.startsWith('~/')
            ? []
            : [`${runtime}/.observability`]),
          '.agent/.observability',
          '.observability',
        ]),
      ];
  const repo = await slotRealpath(vars, vars.remoteRepo);
  const sources: Array<{ relative: string; absolute: string; resolved: string }> = [];
  for (const relative of roots) {
    const absolute = path.posix.join(vars.remoteRepo, relative);
    if (!(await slotFileExists(vars, absolute))) continue;
    const parent = await slotRealpath(vars, path.posix.dirname(absolute));
    if (parent !== repo && !parent.startsWith(`${repo}/`))
      throw new Error(`Scaffolding parent escapes slot repository: ${relative}`);
    sources.push({ relative, absolute, resolved: await slotRealpath(vars, absolute) });
  }
  const configuredExternal = path.posix.join(
    runnerRuntimeDir(vars.remoteRepo, runtime),
    '.observability',
  );
  let external: string | null = null;
  if (!options.recipeArtifactsOnly && (await slotFileExists(vars, configuredExternal))) {
    const resolved = await slotRealpath(vars, configuredExternal);
    const expected = path.posix.join(
      await slotRealpath(vars, path.posix.dirname(configuredExternal)),
      '.observability',
    );
    if (resolved !== expected)
      throw new Error('External runner observations must be an owned directory');
    external = resolved;
    sources.push({ relative: 'runner-observability', absolute: external, resolved });
  }
  const directory = path.join(options.destination, randomUUID());
  if (!sources.length && (!options.recipeArtifactsOnly || !options.recipeOwnerRunId))
    return { directory, roots: 0, moved: 0 };
  const { skipped, retainedRoot, repoRealpath } = await inventoryRebuildableScaffolding(
    vars,
    sources
      .filter((source) => taskRoots.includes(source.relative))
      .map((source) => source.relative),
    options.retainedBase,
  );
  const retainedDir = retainedRoot && path.posix.join(retainedRoot, path.basename(directory));
  for (const entry of skipped)
    if (entry.kind === 'checkout' && retainedDir)
      entry.retainedAt = path.posix.join(retainedDir, entry.path);
  // tar preserves links as links. Copying their targets could leak a mounted
  // reference checkout or lose link metadata when the slot is cleaned.
  const created = await execOnSlot(vars, 'mktemp -d');
  if (created.exitCode !== 0 || !created.stdout.trim())
    throw new Error(`Cannot stage scaffolding archive: ${created.stderr}`);
  const temporary = created.stdout.trim();
  // A failed transfer leaves its partial download; only a finished archive stays.
  let archived = false;
  try {
    const remoteArchive = path.posix.join(temporary, 'scaffolding.tar');
    const checkoutSources = sources.filter((source) => source.absolute !== external);
    const list = path.posix.join(temporary, 'kept-text');
    const listed = checkoutSources.length
      ? listKeptText(
          checkoutSources.map((source) => source.relative),
          skipped.map((entry) => entry.path),
          list,
        )
      : `: > ${shellQuote(list)}`;
    const maxArchiveBytes = options.maxArchiveBytes ?? SCAFFOLDING_ARCHIVE_MAX_BYTES;
    const inventory = options.recipeOwnerRunId
      ? recipeArtifactCommand(vars, {
          kind: 'inventory',
          repo: vars.remoteRepo,
          runId: options.recipeOwnerRunId,
          taskFiles: taskRoots.map((root) => path.posix.join(root, 'TASK.md')),
          fileList: list,
          maxBytes: maxArchiveBytes,
        })
      : '';
    const packed = await execOnSlot(
      vars,
      [
        'set -e',
        `cd ${shellQuote(vars.remoteRepo)}`,
        listed,
        inventory,
        `tar -cf ${shellQuote(remoteArchive)} --null -T ${shellQuote(list)}`,
      ].join('\n'),
      { timeout: 120_000 },
    );
    if (packed.exitCode !== 0) throw new Error(`Cannot pack scaffolding: ${packed.stderr}`);
    const recipeArtifacts: RecipeArtifactSnapshot[] = options.recipeOwnerRunId
      ? parseRecipeArtifactSnapshots(JSON.parse(packed.stdout))
      : [];
    if (options.recipeArtifactsOnly && !recipeArtifacts.length)
      return { directory, roots: 0, moved: 0 };
    const archiveBytes = (await slotStat(vars, remoteArchive)).size;
    if (archiveBytes > maxArchiveBytes)
      throw new Error(
        `Scaffolding archive is ${Math.ceil(archiveBytes / 1024 ** 2)} MB, over the ${Math.floor(maxArchiveBytes / 1024 ** 2)} MB limit`,
      );
    await assertHeavyWriteRoom(directory);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const archive = path.join(directory, 'scaffolding.tar');
    await slotCopyFile(vars, remoteArchive, archive, {
      phase: 'mirror',
      slotId: vars.slotId,
      label: 'release-scaffolding',
    });
    if ((await stat(archive)).size !== (await slotStat(vars, remoteArchive)).size)
      throw new Error('Scaffolding archive transfer incomplete');
    if (external) {
      const externalArchive = path.posix.join(temporary, 'runner-observability.tar');
      const externalList = path.posix.join(temporary, 'kept-observations');
      const packedExternal = await execOnSlot(
        vars,
        `cd ${shellQuote(external)} && ${listKeptText(['.'], [], externalList)} && tar -cf ${shellQuote(externalArchive)} --null -T ${shellQuote(externalList)}`,
        { timeout: 120_000 },
      );
      if (packedExternal.exitCode !== 0)
        throw new Error(`Cannot pack runner observations: ${packedExternal.stderr}`);
      await slotCopyFile(vars, externalArchive, path.join(directory, 'runner-observability.tar'), {
        phase: 'mirror',
        slotId: vars.slotId,
        label: 'release-observability',
      });
      if (
        (await stat(path.join(directory, 'runner-observability.tar'))).size !==
        (await slotStat(vars, externalArchive)).size
      )
        throw new Error('Runner observations archive transfer incomplete');
    }
    await writeFile(
      path.join(directory, 'manifest.json'),
      `${JSON.stringify({ slotId: vars.slotId, sources: sources.map((source) => source.relative), skipped, recipeArtifacts }, null, 2)}\n`,
    );
    archived = true;
    if (recipeArtifacts.length && options.recipeOwnerRunId) {
      await options.beforeRemove();
      const removed = await execOnSlot(
        vars,
        recipeArtifactCommand(vars, {
          kind: 'remove',
          repo: vars.remoteRepo,
          runId: options.recipeOwnerRunId,
          snapshots: recipeArtifacts,
          maxBytes: maxArchiveBytes,
        }),
        { timeout: 120_000, noRetry: true },
      );
      if (removed.exitCode !== 0)
        throw new Error(
          `Cannot remove retained recipe artifacts: ${removed.stderr || removed.stdout}`,
        );
    }
    const removal = [
      ...sources.filter((source) => source.absolute !== external).reverse(),
      ...sources.filter((source) => source.absolute === external),
    ];
    const checkouts = skipped.filter((entry) => entry.kind === 'checkout');
    if (checkouts.length && retainedDir) {
      // One batch across every task root: a clone under one root can own a worktree under the
      // other, and a repair before both moved would point at the clone's old path.
      await options.beforeRemove();
      for (const source of removal)
        if ((await slotRealpath(vars, source.absolute)) !== source.resolved)
          throw new Error(`Scaffolding changed during collection: ${source.relative}`);
      await retainNestedCheckouts(vars, checkouts, retainedDir, repoRealpath);
    }
    for (const source of removal) {
      await options.beforeRemove();
      if ((await slotRealpath(vars, source.absolute)) !== source.resolved)
        throw new Error(`Scaffolding changed during collection: ${source.relative}`);
      await slotDeletePath(vars, source.absolute);
    }
    return {
      directory,
      roots: sources.length + recipeArtifacts.length,
      moved: retainedDir ? skipped.filter((entry) => entry.kind === 'checkout').length : 0,
    };
  } finally {
    try {
      await slotDeletePath(vars, temporary);
    } finally {
      // Runs even when the slot side is unreachable: an unfinished archive can be gigabytes.
      // A destination that could not be created has nothing to remove.
      if (!archived) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
