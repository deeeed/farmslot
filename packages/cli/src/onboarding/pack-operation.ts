// onboarding/pack-operation.ts: plan an import or update, then apply exactly what the plan showed.
// The plan's content waits in staging; apply rebuilds the plan from it and refuses a different one.
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

import type { PackOrigin, PackPreferences, ProjectPlan } from '@farmslot/protocol';
import { isGitPackSource } from '@farmslot/protocol/node/farmslot-home';
import { sourceBoundProjects } from '@farmslot/slot-config';

import {
  type AddProgress,
  type AddResult,
  childStdio,
  filterPackProjects,
  projectAddLocked,
  requireValidPack,
} from './add.js';
import type { CloneStdio } from './clone-progress.js';
import { type PackProject, projectName, projectShortName } from './pack.js';
import { isPackArchive, stagePackArchive } from './pack-archive.js';
import { type PackTree, sameContent } from './pack-compare.js';
import { AddError, PackOperationError } from './pack-error.js';
import { type OverwritePolicy } from './pack-files.js';
import { planCommits, planDigest, planFiles, planScripts } from './pack-plan.js';
import {
  assertNotSourceBound,
  packSourceUrl,
  recordedPackSource,
  withoutUrlCredentials,
} from './pack-source.js';
import { openStaging, packStagingRoot, type StagedPack, stagePackSource } from './pack-stage.js';
import {
  applyPackUpdate,
  assertNoConflicts,
  assertPackIdle,
  overwriteOnly,
  type PackUpdate,
  preparePackUpdate,
  REFUSE_CONFLICTS,
} from './pack-sync.js';
import { type PoolSlot, readPool, writeJsonAtomic } from './pool-config.js';
import { resolveProjectSlotSizing } from './slot-sizing.js';
import {
  initWorkspaceState,
  type PackState,
  readState,
  withWorkspaceLockAsync,
  type Workspace,
  workspacePoolDir,
  workspacePoolFile,
  type WorkspaceState,
  writeState,
} from './workspace.js';

export interface PackImportRequest {
  kind: 'import';
  /** Git URL, `owner/repo`, directory, `.zip` or `.tar.gz`. */
  source: string;
  ref?: string;
  projects?: string[];
  /** `<N>` or `<project=N>`. */
  slots?: string[];
  /** Local checkout new slot clones borrow objects from. */
  reference?: string;
  /** Register the pack as the owner of this project directory, placed by hand. */
  claim?: string;
}

export interface PackUpdateRequest {
  kind: 'update';
  project: string;
  /** Follow this branch, tag or commit from now on; `HEAD` returns to the default branch. */
  ref?: string;
}

export type PackRequest = PackImportRequest | PackUpdateRequest;

export interface ApplyOptions {
  operationId: string;
  planId: string;
  /** Exact `projects/<name>/<file>` paths, or every conflict the plan listed. */
  overwriteLocal?: readonly string[] | 'all';
  /** Imports only: register, clone and sync; setup and preflight wait. */
  noSetup?: boolean;
  /** Imports only. A choice left out keeps the pack's earlier one. */
  preferences?: PackPreferences;
}

export interface ApplyResult {
  pack: string;
  projects: string[];
  slots: string[];
  /** Projects whose slots failed to install; empty when complete. */
  failures: string[];
  add?: AddResult;
}

const LOCK_WAIT_MS = 10 * 60 * 1000;
const REQUEST_FILE = 'operation.json';

/** `owner/repo` means GitHub only when no local path has that name. */
export function expandPackInput(source: string): string {
  if (existsSync(resolve(source)) || !/^[A-Za-z0-9][\w-]*\/[\w.-]+$/.test(source)) return source;
  return `https://github.com/${source}`;
}

function openState(ws: Workspace): WorkspaceState {
  return (
    readState(ws) ??
    initWorkspaceState(ws, { source: { mode: 'local', path: ws.farmslotDir } }).state
  );
}

/** The installed pack that owns `project`, by project or pack name. */
export function installedPack(state: WorkspaceState | null, project: string): [string, PackState] {
  assertNotSourceBound([project]);
  const packs = Object.entries(state?.packs ?? {});
  const found =
    packs.find(([, pack]) => pack.projects.includes(project)) ??
    packs.find(([name]) => name === project);
  if (!found)
    throw new PackOperationError(
      'NOT_INSTALLED',
      `project '${project}' was not installed from a pack; connect it with: farmslot project import <url> --claim ${project}`,
    );
  return found;
}

export function stageInstalled(
  name: string,
  installed: PackState,
  ref: string | undefined,
  ws: Workspace,
  staging: string,
  stdio: CloneStdio,
  info: (message: string) => void,
): StagedPack {
  if (installed.origin?.kind === 'archive')
    throw new PackOperationError(
      'SOURCE_REFUSED',
      `pack ${name} was installed from an archive, which has nothing to check; import the newer archive instead`,
    );
  const follow = ref === undefined ? installed.origin?.ref : ref === 'HEAD' ? undefined : ref;
  return stagePackSource(recordedPackSource(installed.source), follow, ws, staging, stdio, info);
}

async function stageRequest(
  request: PackRequest,
  ws: Workspace,
  state: WorkspaceState,
  staging: string,
  progress: AddProgress,
): Promise<StagedPack> {
  const stdio = childStdio(progress);
  if (request.kind === 'update') {
    const [name, installed] = installedPack(state, request.project);
    return stageInstalled(name, installed, request.ref, ws, staging, stdio, progress.info);
  }
  const source = expandPackInput(request.source);
  if (!isGitPackSource(source) && isPackArchive(source)) {
    if (request.ref !== undefined)
      throw new PackOperationError(
        'REF_MISSING',
        'an archive has no refs; import the Git URL to follow one',
      );
    return stagePackArchive(resolve(source), ws, staging);
  }
  return stagePackSource(source, request.ref, ws, staging, stdio, progress.info);
}

interface PreparedOperation {
  plan: ProjectPlan;
  update: PackUpdate;
  poolSlots: PoolSlot[];
}

/** What makes an import impossible whatever the operator accepts. */
function importBlockers(
  request: PackImportRequest,
  { staged, pack, projects }: PackUpdate,
  ws: Workspace,
  state: WorkspaceState,
): { blockers: string[]; claimable: string[] } {
  const blockers: string[] = [];
  const claimable: string[] = [];
  const previous = state.packs[pack.name];
  const sameSource = () => {
    if (!previous) return true;
    if (!isGitPackSource(staged.source)) return previous.source === staged.source;
    return (
      isGitPackSource(previous.source) &&
      packSourceUrl(recordedPackSource(previous.source)) === staged.origin.sourceUrl
    );
  };
  if (!sameSource())
    blockers.push(
      `pack '${pack.name}' is already installed from ${withoutUrlCredentials(previous.source)}`,
    );
  const bound = sourceBoundProjects();
  for (const proj of projects) {
    const name = projectName(proj);
    const owner = Object.entries(state.packs).find(([, entry]) =>
      entry.projects.includes(name),
    )?.[0];
    if (bound.has(name))
      blockers.push(`project '${name}' follows a declared source (farmslot sources)`);
    else if (owner && owner !== pack.name)
      blockers.push(`project '${name}' belongs to pack '${owner}'`);
    else if (!owner && request.claim !== name && existsSync(join(ws.projectsDir, name))) {
      claimable.push(name);
      blockers.push(
        `projects/${name} exists and no pack owns it; let this pack claim it, or move it aside`,
      );
    }
  }
  if (request.claim && !existsSync(join(ws.projectsDir, request.claim, 'project.json')))
    blockers.push(`projects/${request.claim} does not exist, so there is nothing to claim`);
  return { blockers, claimable };
}

function slotNotes(
  { projects, pack, base, staged }: PackUpdate,
  poolSlots: readonly PoolSlot[],
): string[] {
  return projects.flatMap((proj) => {
    const name = projectName(proj);
    const offered = base?.pack.projects.find((entry) => projectName(entry) === name)?.slots ?? 0;
    const existing = poolSlots.filter((slot) => slot.project === name).length;
    if (proj.slots <= Math.max(existing, offered)) return [];
    const count = pack.projects.length > 1 ? ` --project ${projectShortName(proj)}` : '';
    return [
      `the pack asks for ${proj.slots} slot(s) for ${name} and ${existing} exist; an update adds none. Create them with: farmslot project add ${staged.source}${count}`,
    ];
  });
}

/** Whether the staged content and commits are exactly the ones installed, with nothing to repair. */
function isInstalled(update: PackUpdate, installed?: PackState): boolean {
  const { staged, base, upstream, projects, resolutions } = update;
  const same = ({ installedSha, submodules }: Partial<PackOrigin> = {}) =>
    JSON.stringify([installedSha, submodules]);
  if (!base || same(installed?.origin) !== same(staged.origin)) return false;
  if ([...resolutions.values()].some(({ files }) => files.some((f) => f.change !== 'keep-local')))
    return false;
  // A project of the pack that is not installed has no base, and no part in this answer.
  const synced = (tree: PackTree) =>
    new Map(
      [...tree].filter(
        ([rel]) =>
          !rel.startsWith('projects/') || projects.some(({ dir }) => rel.startsWith(`${dir}/`)),
      ),
    );
  const [before, after] = [synced(base.tree), synced(upstream.tree)];
  return (
    before.size === after.size &&
    [...after].every(([rel, content]) => {
      const was = before.get(rel);
      return was !== undefined && sameContent(was, content);
    })
  );
}

function prepareOperation(
  request: PackRequest,
  operationId: string,
  staged: StagedPack,
  ws: Workspace,
  state: WorkspaceState,
  progress: AddProgress,
  overwrite: OverwritePolicy = REFUSE_CONFLICTS,
): PreparedOperation {
  const poolSlots = readPool(workspacePoolFile(ws, state)).slots;
  let only: string[] | undefined;
  if (request.kind === 'import') {
    const pack = requireValidPack(staged.dir, workspacePoolDir(ws, state));
    const selectors = request.claim ? [request.claim] : request.projects;
    only = filterPackProjects(pack, selectors).projects.map(projectName);
  }
  const update = preparePackUpdate(staged, ws, state, progress, overwrite, only);
  if (request.kind === 'update')
    assertSameName(update, installedPack(state, request.project)[0], ws);
  const { pack, projects, upstream, base } = update;
  const importing = request.kind === 'import' ? request : undefined;
  const sizing = resolveProjectSlotSizing(
    projects,
    { slots: importing?.claim ? undefined : importing?.slots },
    (message) => new AddError(message),
  );
  const slotsOf = (proj: PackProject) =>
    importing && !importing.claim
      ? (sizing.get(projectName(proj))?.slots ?? proj.slots)
      : poolSlots.filter((slot) => slot.project === projectName(proj)).length;
  const planned = projects.map((proj) => {
    const json = upstream.tree.get(`${proj.dir}/project.json`);
    const { repo_url: repoUrl = '' } = JSON.parse(String(json)) as { repo_url?: string };
    return {
      name: projectName(proj),
      repoUrl,
      platform: proj.platform,
      slots: slotsOf(proj),
    };
  });
  const installed = state.packs[pack.name];
  const notes = importing && !importing.claim ? [] : slotNotes(update, poolSlots);
  if (installed && !base)
    notes.push(
      'the installed version is unknown, so every file that differs from the pack is a conflict',
    );
  const plan: ProjectPlan = {
    planId: planDigest(update, [request, planned, installed ?? null]),
    operationId,
    kind: request.kind,
    pack: { name: pack.name, ...(pack.description ? { description: pack.description } : {}) },
    commits: planCommits(staged, installed?.origin),
    projects: planned,
    scripts: planScripts(upstream, base, projects),
    files: planFiles(update),
    ...(importing ? importBlockers(importing, update, ws, state) : { blockers: [], claimable: [] }),
    autoUpdateHook: Boolean(pack.hooks?.auto_update),
    notes,
    upToDate: !importing && isInstalled(update, installed),
  };
  return { plan, update, poolSlots };
}

/** Fetch, validate and compare. Runs no pack code and installs nothing. */
export function planPackOperation(
  request: PackRequest,
  ws: Workspace,
  progress: AddProgress,
  operationId: string = randomUUID(),
): Promise<ProjectPlan> {
  return withWorkspaceLockAsync(
    ws,
    async () => {
      const state = openState(ws);
      const staging = openStaging(operationId);
      try {
        const staged = await stageRequest(request, ws, state, staging, progress);
        const { plan } = prepareOperation(request, operationId, staged, ws, state, progress);
        writeJsonAtomic(join(staging, REQUEST_FILE), { request, staged });
        return plan;
      } catch (error) {
        rmSync(staging, { recursive: true, force: true });
        throw error;
      }
    },
    { lockWaitMs: LOCK_WAIT_MS, onWait: progress.info },
  );
}

/** Drop a plan nobody will apply. */
export function discardPlan(operationId: string): void {
  rmSync(join(packStagingRoot(), operationId), { recursive: true, force: true });
}

function readOperation(operationId: string): { request: PackRequest; staged: StagedPack } {
  const root = packStagingRoot();
  // Compared with the listing, so an id can never name a path outside staging.
  const known = existsSync(root) && readdirSync(root).includes(operationId);
  const file = join(root, operationId, REQUEST_FILE);
  if (!known || !existsSync(file))
    throw new PackOperationError(
      'PLAN_STALE',
      'this plan was applied, discarded or expired; review again',
    );
  return JSON.parse(readFileSync(file, 'utf-8')) as { request: PackRequest; staged: StagedPack };
}

/** Install the content a plan showed. Refuses when anything the plan compared has changed since. */
export function applyPackOperation(
  options: ApplyOptions,
  ws: Workspace,
  progress: AddProgress,
): Promise<ApplyResult> {
  return withWorkspaceLockAsync(ws, () => applyLocked(options, ws, progress), {
    lockWaitMs: LOCK_WAIT_MS,
    onWait: progress.info,
  });
}

async function applyLocked(
  options: ApplyOptions,
  ws: Workspace,
  progress: AddProgress,
): Promise<ApplyResult> {
  const { operationId, planId, overwriteLocal = [] } = options;
  const { request, staged } = readOperation(operationId);
  const state = openState(ws);
  const { plan } = prepareOperation(request, operationId, staged, ws, state, progress);
  if (plan.planId !== planId)
    throw new PackOperationError(
      'PLAN_STALE',
      'the installed files or the pack changed since this plan was made; review again',
    );
  if (plan.blockers.length > 0)
    throw new PackOperationError('NAME_TAKEN', plan.blockers.join('; '));
  const conflicts = plan.files
    .filter(({ change }) => change === 'conflict')
    .map(({ path }) => path);
  const overwrite = overwriteOnly(overwriteLocal === 'all' ? conflicts : overwriteLocal);
  const { update, poolSlots } = prepareOperation(
    request,
    operationId,
    staged,
    ws,
    state,
    progress,
    overwrite,
  );
  assertNoConflicts(update);
  const names = update.projects.map(projectName);
  const result = await installPrepared(request, update, ws, state, progress, options, poolSlots);
  discardPlan(operationId);
  return { pack: update.pack.name, projects: names, ...result };
}

/** `before` with the choices that were made; one left out stays as it was. */
function withChoices(
  before: PackPreferences | undefined,
  { autoCheckUpdates, allowAutoUpdateHook }: PackPreferences = {},
): PackPreferences {
  return {
    ...before,
    ...(autoCheckUpdates === undefined ? {} : { autoCheckUpdates }),
    ...(allowAutoUpdateHook === undefined ? {} : { allowAutoUpdateHook }),
  };
}

async function installPrepared(
  request: PackRequest,
  update: PackUpdate,
  ws: Workspace,
  state: WorkspaceState,
  progress: AddProgress,
  options: ApplyOptions,
  poolSlots: readonly PoolSlot[],
): Promise<Pick<ApplyResult, 'slots' | 'failures' | 'add'>> {
  const names = update.projects.map(projectName);
  const previous = state.packs[update.pack.name];
  // Only a pack new to this farm starts with its own updater off: one installed before the choice
  // existed keeps running it.
  const before = previous ? previous.preferences : { allowAutoUpdateHook: false };
  const preferences = withChoices(before, options.preferences);
  if (request.kind === 'import' && !request.claim) {
    assertPackIdle(ws, names);
    const add = await projectAddLocked(update.staged.source, ws, progress, {
      staged: update.staged,
      overwrite: update.overwrite,
      noSetup: options.noSetup,
      projects: request.projects,
      slots: request.slots,
      reference: request.reference,
      preferences,
    });
    return { slots: add.slots, failures: add.failures, add };
  }
  const slots = poolSlots
    .filter((slot) => slot.project && names.includes(slot.project))
    .map(({ id }) => id);
  const claim = request.kind === 'import' ? { claim: { slots }, preferences } : {};
  applyPackUpdate(update, ws, state, progress, claim);
  return { slots, failures: [] };
}

export function assertSameName({ pack }: PackUpdate, name: string, ws: Workspace): void {
  if (pack.name === name) return;
  throw new PackOperationError(
    'PACK_INVALID',
    `pack ${name} is now named '${pack.name}'; remove '${name}' from ${ws.statePath} and add the pack again`,
  );
}

/** Save choices for the pack that owns `project`. */
export function savePackPreferences(
  project: string,
  chosen: PackPreferences,
  ws: Workspace,
): Promise<void> {
  const save = async () => {
    const state = readState(ws);
    const [name, pack] = installedPack(state, project);
    if (!state) return;
    const preferences = withChoices(pack.preferences, chosen);
    writeState(ws, { ...state, packs: { ...state.packs, [name]: { ...pack, preferences } } });
  };
  // A running import holds the lock for minutes; a switch says so instead of waiting for it.
  return withWorkspaceLockAsync(ws, save, { lockWaitMs: 3_000 });
}
