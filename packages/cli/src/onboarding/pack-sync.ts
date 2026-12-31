// onboarding/pack-sync.ts: bring an installed pack to staged content. `farmslot update` and
// `farmslot project update` share it, so neither undoes the local edits the other kept.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ACTIVE_RUN_STATUSES, type PackPreferences } from '@farmslot/protocol';
import { resolveFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { sourceBoundProjects } from '@farmslot/slot-config';

import {
  type AddProgress,
  assertProjectOwnership,
  registerProject,
  repairRegisteredProjectLinks,
  requireValidPack,
  runPackHook,
} from './add.js';
import { hashPackDir, type PackJson, type PackProject, projectName } from './pack.js';
import { PackOperationError } from './pack-error.js';
import {
  assertInstallable,
  assertNoUrlCredentials,
  keepInstalledBase,
  type OverwritePolicy,
  type PackSnapshot,
  type ProjectResolution,
  readInstalledBase,
  readPackSnapshot,
  resolveAccepted,
  resolveProject,
  writeInstalledBase,
} from './pack-files.js';
import { assertNotSourceBound } from './pack-source.js';
import { installStagedPack, nextOrigin, type StagedPack } from './pack-stage.js';
import { recoverInterruptedSync } from './project-recovery.js';
import {
  type PackState,
  type Workspace,
  workspacePoolDir,
  type WorkspaceState,
  writeState,
} from './workspace.js';

/** Refuse on any conflict except in these exact `projects/<name>/<file>` paths. */
export function overwriteOnly(paths: readonly string[]): OverwritePolicy {
  const allowed = new Set(paths);
  return { file: (project, rel) => allowed.has(`projects/${project}/${rel}`), settings: true };
}

export const REFUSE_CONFLICTS = overwriteOnly([]);

export interface PackUpdate {
  staged: StagedPack;
  pack: PackJson;
  upstream: PackSnapshot;
  base: PackSnapshot | undefined;
  hash: string;
  /** Projects this update installs. */
  projects: PackProject[];
  resolutions: Map<string, ProjectResolution>;
  /** Local edits the pack also changed and the policy does not let it replace. */
  conflicts: string[];
  overwrite: OverwritePolicy;
}

/** Installed projects, plus those the pack added since. One skipped at install stays out. */
function projectsToSync(
  pack: PackJson,
  installed: PackState | undefined,
  base: PackSnapshot | undefined,
): PackProject[] {
  if (!base) return pack.projects;
  const offered = new Set(base.pack.projects.map(projectName));
  return pack.projects.filter((proj) => {
    const name = projectName(proj);
    return installed?.projects.includes(name) || !offered.has(name);
  });
}

/** Compare staged content with the installation. Changes nothing but an interrupted sync's leftovers. */
export function preparePackUpdate(
  staged: StagedPack,
  ws: Workspace,
  state: WorkspaceState,
  progress: AddProgress,
  overwrite: OverwritePolicy = REFUSE_CONFLICTS,
  only?: readonly string[],
): PackUpdate {
  const pack = requireValidPack(staged.dir, workspacePoolDir(ws, state));
  const installed = state.packs[pack.name];
  const base = readInstalledBase(ws, pack.name, installed);
  const upstream = readPackSnapshot(staged.dir, pack, ws);
  const projects = only
    ? pack.projects.filter((proj) => only.includes(projectName(proj)))
    : projectsToSync(pack, installed, base);
  assertInstallable(upstream, projects);
  // Before the repairs below: a source-bound project is not this pack's to touch. An import lists
  // it as a blocker instead.
  if (!only) assertNotSourceBound(projects.map(projectName));
  const bound = sourceBoundProjects();
  for (const proj of projects) {
    const name = projectName(proj);
    if (!installed?.projects.includes(name) || bound.has(name)) continue;
    recoverInterruptedSync(name, ws, progress);
    if (!existsSync(join(staged.checkout, proj.dir))) continue;
    const repaired = repairRegisteredProjectLinks(proj, staged.checkout, ws, state, pack.name);
    if (repaired) progress.info(`restored ${repaired} relative pack link(s) in ${name}`);
  }
  const resolutions = new Map(
    projects.map((proj) => [
      projectName(proj),
      resolveProject(proj, staged.dir, ws, base, upstream, overwrite),
    ]),
  );
  for (const [name, { projectJson }] of resolutions)
    assertNoUrlCredentials(pack.name, name, projectJson);
  const conflicts = [...resolutions].flatMap(([name, { files }]) =>
    files
      .filter(({ rel, change }) => change === 'conflict' && !overwrite.file(name, rel))
      .map(({ rel }) => `projects/${name}/${rel}`),
  );
  return {
    staged,
    pack,
    upstream,
    base,
    hash: hashPackDir(staged.dir),
    projects,
    resolutions,
    conflicts,
    overwrite,
  };
}

/** Runs of `projects` a gateway on this checkout is driving, from its run records. */
export function activeRuns(ws: Workspace, projects: readonly string[]): string[] {
  const { runs } = resolveFarmPaths({ role: 'gateway', checkoutRoot: ws.farmslotDir }).state;
  if (!existsSync(runs)) return [];
  return readdirSync(runs)
    .filter((file) => file.endsWith('.json'))
    .flatMap((file) => {
      let run: { id?: unknown; status?: unknown; project?: unknown };
      try {
        run = JSON.parse(readFileSync(join(runs, file), 'utf-8')) as typeof run;
      } catch (error) {
        // A record archived since the listing is no longer active; a malformed one is the gateway's
        // to report and names no project.
        if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT')
          return [];
        throw error;
      }
      return typeof run?.id === 'string' &&
        projects.some((name) => name === run.project) &&
        ACTIVE_RUN_STATUSES.some((status) => status === run.status)
        ? [run.id]
        : [];
    });
}

export function assertPackIdle(ws: Workspace, projects: readonly string[]): void {
  const active = activeRuns(ws, projects);
  if (active.length > 0)
    throw new PackOperationError(
      'PROJECT_BUSY',
      `${active.length} active run(s) use ${projects.join(', ')}: ${active.join(', ')}; retry when they finish`,
      active,
    );
}

export function assertNoConflicts(update: PackUpdate): void {
  const { conflicts, base, pack } = update;
  if (conflicts.length === 0) return;
  const why = base
    ? 'were changed or removed here, and the pack has its own version'
    : 'differ from the pack, and the installed version is unknown, so a local edit cannot be told from a pack change';
  throw new PackOperationError(
    'LOCAL_CONFLICT',
    `pack ${pack.name}: ${conflicts.length} file(s) ${why}: ${conflicts.join(', ')}. Review with \`farmslot project update ${projectName(update.projects[0])} --dry-run\`; --overwrite-local takes the pack's version and backs yours up`,
  );
}

/**
 * Install a prepared update and record it. Never writes the pool: slots, ports, devices and
 * per-slot settings live there.
 */
export function applyPackUpdate(
  update: PackUpdate,
  ws: Workspace,
  state: WorkspaceState,
  progress: AddProgress,
  options: { claim?: { slots: string[] }; preferences?: PackPreferences } = {},
): WorkspaceState {
  const { staged, pack, upstream, projects } = update;
  const names = projects.map(projectName);
  assertNoConflicts(update);
  assertPackIdle(ws, names);
  // Ownership is judged before this pack claims anything: a project it newly ships must not take
  // another pack's directory, or destroy one nobody registered.
  if (!options.claim)
    for (const name of names)
      assertProjectOwnership(name, pack.name, state, join(ws.projectsDir, name));
  keepInstalledBase(ws, pack.name, update.base);
  installStagedPack(staged, ws, progress.info);
  if (!options.claim) runPackHook(pack, 'sync', staged.checkout, ws, progress);
  const before = state.packs[pack.name];
  const claimed: PackState = {
    ...before,
    hash: before?.hash ?? '',
    source: staged.source,
    projects: [...new Set([...(before?.projects ?? []), ...names])],
    slots: [...new Set([...(before?.slots ?? []), ...(options.claim?.slots ?? [])])],
    ...(options.preferences ? { preferences: options.preferences } : {}),
  };
  // Claim before copying and keep the old hash: a failed sync is retried, and never sees its own
  // half-copied directory as somebody else's.
  const withPack = (entry: PackState): WorkspaceState => ({
    ...state,
    packs: { ...state.packs, [pack.name]: entry },
  });
  writeState(ws, withPack(claimed));
  for (const proj of projects) {
    // Compared again: the sync hook ran since, and an operator may have saved a setting.
    const { base, overwrite } = update;
    const latest = resolveAccepted(proj, staged.checkout, ws, base, upstream, overwrite);
    registerProject(proj, staged.checkout, ws, withPack(claimed), pack.name, progress, latest);
  }
  writeInstalledBase(ws, pack.name, upstream, projects);
  const complete = claimed.projects.every((name) => names.includes(name));
  // An empty hash marks slots `project add` still has to build; content alone cannot clear it.
  const built = options.claim ? names.length === pack.projects.length : before?.hash !== '';
  const next = withPack({
    ...claimed,
    hash: built ? update.hash : '',
    ...nextOrigin(before, staged, complete),
  });
  writeState(ws, next);
  return next;
}
