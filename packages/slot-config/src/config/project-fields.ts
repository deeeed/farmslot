import path from 'node:path';

import { DEFAULT_TASK_DIR } from '@farmslot/protocol';
import {
  listProjectTaskRoots,
  orchestratorTaskRoot,
  type ProjectTaskRoot,
} from '@farmslot/protocol/node/farm-layout';

import { currentFarmLayout } from './paths.js';
import type { RawProjectJson } from './project-types.js';

export function getProjectField(projectJson: RawProjectJson, dotpath: string): string {
  const raw = getProjectFieldRaw(projectJson, dotpath);
  if (typeof raw === 'string') return raw;
  // Numbers and booleans stringify. Returning '' for them made every numeric
  // project.json field invisible to shell callers, which read this through
  // `farmslot internal project-field` and then apply `${VAR:-<default>}` — so a
  // configured value (e.g. timeouts.build_manifest_s=600) silently lost to a
  // hardcoded preflight default. Objects and arrays stay '' on purpose: they
  // have no single shell value.
  if (typeof raw === 'number') return Number.isFinite(raw) ? String(raw) : '';
  if (typeof raw === 'boolean') return String(raw);
  return '';
}

export function getProjectFieldRaw(projectJson: RawProjectJson, dotpath: string): unknown {
  let current: unknown = projectJson;
  for (const key of dotpath.split('.')) {
    if (current && typeof current === 'object') {
      current = (current as Record<string, unknown>)[key];
    } else {
      return undefined;
    }
  }
  return current;
}

/** Canonical project runtime namespace, shared by loaders and lifecycle consumers. */
export function resolveProjectRuntimeDirName(projectJson: RawProjectJson): string {
  return getProjectField(projectJson, 'paths.runtime_dir') || '.agent';
}

/** Worker-repo task root: `task_dir` overrides `paths.artifact_dir`, then protocol default. */
export function resolveProjectTaskDirName(projectJson: RawProjectJson): string {
  const explicit = getProjectField(projectJson, 'task_dir');
  if (explicit) return explicit;
  const artifactDir = getProjectField(projectJson, 'paths.artifact_dir');
  if (artifactDir) return artifactDir;
  return DEFAULT_TASK_DIR;
}

export function isMockModeProject(projectJson?: RawProjectJson | null): boolean {
  return Boolean(projectJson?.external?.mock_mode);
}

/** The flow dir under a project's task root that holds eval experiment roots. */
export const EVAL_TASK_FLOW = 'evals';

/** Where the gateway keeps a project's run task folders (the protocol farm layout). */
export function getOrchestratorTaskRoot(
  projectName: string,
  projectJson?: RawProjectJson | null,
): string {
  return orchestratorTaskRoot(currentFarmLayout(), projectName, isMockModeProject(projectJson));
}

/** The non-mock task root of every project dir (see listProjectTaskRoots), for gateway scans. */
export function projectTaskRoots(): Promise<ProjectTaskRoot[]> {
  return listProjectTaskRoots(currentFarmLayout());
}

export function resolveTaskRelDir(
  taskFile: string,
  taskRoot: string,
  taskFilename = 'TASK.md',
): string | null {
  const normalizedTaskRoot = path.resolve(taskRoot);
  const normalizedTaskFile = path.resolve(taskFile);
  if (path.basename(normalizedTaskFile) !== taskFilename) return null;
  const relativeTaskPath = path.relative(normalizedTaskRoot, normalizedTaskFile);
  if (
    relativeTaskPath === '..' ||
    relativeTaskPath.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeTaskPath)
  ) {
    return null;
  }
  const relativeTaskDir = path.dirname(relativeTaskPath);
  return relativeTaskDir === '.' ? '' : relativeTaskDir;
}

/** Slot.taskFile should be `fix/foo`, not `temp/tasks/fix/foo/TASK.md`. */
export function normalizeSlotTaskRel(taskFile: string, taskDirName: string): string {
  let rel = taskFile.replace(/\\/g, '/').replace(/\/+$/, '');
  const base = rel.split('/').pop() ?? '';
  if (/\.(md|json)$/i.test(base)) {
    rel = rel.slice(0, Math.max(0, rel.length - base.length - 1));
  }
  const dir = taskDirName.replace(/\\/g, '/');
  if (rel === dir) return '';
  if (rel.startsWith(`${dir}/`)) rel = rel.slice(dir.length + 1);
  return rel;
}
