// The configured project of a native session: by its pool slot's folder, else by its repository.
import { repoFromRemoteUrl } from '@farmslot/agent-runtime/native/cwd-git';
import type {
  NativeSessionProject,
  NativeSessionWorkLinks,
  Principal,
  ProjectConfig,
} from '@farmslot/protocol';

import { loadSlotVars } from '../core/config.js';
import { readMachinePoolSnapshot } from '../fleet/machine-pool-snapshot.js';
import { loadProjectConfigs } from '../fleet/state.js';
import { isAdminPrincipal } from '../security/authorization.js';

/** As long as the owning host's own repo detection may lag. */
const TTL_MS = 15_000;

export interface SlotFolder {
  executionNodeId: string;
  cwd: string;
  slotId: string;
  project: string;
}

export interface SessionProjectIndex {
  byId: ReadonlyMap<string, NativeSessionProject>;
  /** Lowercase `owner/repo`; `null` once several projects declare it, so none is guessed. */
  byRepo: ReadonlyMap<string, NativeSessionProject | null>;
  /** `null` once several slots share the folder. */
  byFolder: ReadonlyMap<string, SlotFolder | null>;
}

type ProjectRepo = Pick<ProjectConfig, 'name' | 'repoUrl'> & { ci: { repo: string } };

const folderKey = (executionNodeId: string, cwd: string) =>
  `${executionNodeId}\u0000${cwd.replace(/(?<=.)\/+$/u, '')}`;

export function indexSessionProjects(
  projects: readonly ProjectRepo[],
  slots: readonly SlotFolder[],
): SessionProjectIndex {
  const byId = new Map<string, NativeSessionProject>();
  const byRepo = new Map<string, NativeSessionProject | null>();
  for (const { name, repoUrl, ci } of projects) {
    const declared = [...new Set([ci.repo, repoFromRemoteUrl(repoUrl)])].filter(Boolean);
    const project = {
      id: name,
      label: name.replace(/-farm$/u, ''),
      ...(declared[0] ? { repo: declared[0] } : {}),
    };
    byId.set(name, project);
    for (const key of new Set(declared.map((repo) => repo!.toLowerCase())))
      byRepo.set(key, byRepo.has(key) ? null : project);
  }
  const byFolder = new Map<string, SlotFolder | null>();
  for (const slot of slots) {
    const key = folderKey(slot.executionNodeId, slot.cwd);
    byFolder.set(key, byFolder.has(key) ? null : slot);
  }
  return {
    byId,
    byRepo,
    byFolder,
  };
}

export interface ProjectRow {
  executionNodeId?: string;
  cwd?: string;
  workLinks?: Pick<NativeSessionWorkLinks, 'project' | 'repo'>;
}

/** The slot of the very folder first, then the linked project, then the repository. */
export function resolveSessionProject(
  { executionNodeId = 'local', cwd, workLinks }: ProjectRow,
  { byId, byRepo, byFolder }: SessionProjectIndex,
): NativeSessionProject | undefined {
  const slot = cwd ? byFolder.get(folderKey(executionNodeId, cwd)) : undefined;
  if (slot) {
    const project = byId.get(slot.project) ?? { id: slot.project, label: slot.project };
    return { ...project, slotId: slot.slotId };
  }
  const linked = workLinks?.project ? byId.get(workLinks.project) : undefined;
  return linked ?? byRepo.get(workLinks?.repo?.toLowerCase() ?? '') ?? undefined;
}

async function slotFolders(): Promise<SlotFolder[]> {
  const snapshot = readMachinePoolSnapshot();
  const folders: SlotFolder[] = [];
  for (const [machine, entries] of snapshot.entriesByMachine) {
    const executionNodeId = snapshot.localMachines.includes(machine) ? 'local' : machine;
    for (const { pool } of entries)
      for (const slot of Array.isArray(pool.slots) ? pool.slots : []) {
        if (!slot.repo) continue;
        const vars = await loadSlotVars(slot.id, snapshot.poolBySlot.get(slot.id) ?? []);
        folders.push({
          executionNodeId,
          cwd: vars.remoteRepo,
          slotId: slot.id,
          project: vars.projectName,
        });
      }
  }
  return folders;
}

let held: { readAt: number; index: SessionProjectIndex } | undefined;
let pending: Promise<SessionProjectIndex> | undefined;

/** One read of the farm's configuration for every list within the window, never one per session. */
function sessionProjectIndex(): Promise<SessionProjectIndex> {
  if (held && Date.now() - held.readAt < TTL_MS) return Promise.resolve(held.index);
  pending ??= Promise.all([loadProjectConfigs(), slotFolders()])
    .then(([projects, slots]) => {
      const index = indexSessionProjects(projects, slots);
      held = { readAt: Date.now(), index };
      return index;
    })
    .finally(() => {
      pending = undefined;
    });
  return pending;
}

/** Adds `project` to the session or sessions of a native result, for the farm's admins. */
export async function withSessionProjects(result: unknown, principal: Principal): Promise<unknown> {
  // Projects and slots are the farm's configuration, which `config.projects` gives to admins only.
  if (!result || typeof result !== 'object' || !isAdminPrincipal(principal)) return result;
  const one = 'session' in result && result.session && typeof result.session === 'object';
  const many = 'sessions' in result && Array.isArray(result.sessions);
  if (!one && !many) return result;
  let index: SessionProjectIndex;
  try {
    index = await sessionProjectIndex();
  } catch (error) {
    // A project is a hint on the row: a broken pool or project file must not hide the sessions.
    console.warn(`[session-projects] could not read the farm's projects: ${String(error)}`);
    return result;
  }
  const add = (row: ProjectRow) => {
    const project = resolveSessionProject(row, index);
    return project ? { ...row, project } : row;
  };
  return {
    ...result,
    ...(one ? { session: add(result.session as ProjectRow) } : {}),
    ...(many ? { sessions: (result.sessions as ProjectRow[]).map(add) } : {}),
  };
}
