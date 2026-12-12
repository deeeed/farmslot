import path from 'node:path';

import type { Run } from '@farmslot/protocol';
import { currentFarmPaths, legacyRemoteFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { reportedFarmPaths, resolveEffectiveDomain } from '@farmslot/slot-config';

import {
  getOrchestratorTaskRoot,
  loadMachineSlots,
  loadSlotVars,
  type ProjectVars,
  resolveProjectRuntimeDir,
  resolveProjectTaskDirName,
  type SlotVars,
} from '../core/config.js';
import { isLocal } from '../core/locality.js';
import { withProjectMachineEnv } from '../core/project-env.js';
import { farmslotDirectoryForSlot } from '../tasks/agent-runtime-script.js';

import { blindHostRoots } from './blind-git.js';

/** The slot's configured resource ports, which the worker boundary leaves reachable. */
export function slotResourcePorts(vars: SlotVars): Record<string, number> {
  return Object.fromEntries(
    Object.entries(vars.resourceVars)
      .filter(([name, value]) => (name === 'port' || name.endsWith('_port')) && value.trim())
      .map(([name, value]) => [name, Number(value)]),
  );
}

/**
 * Every boundary write (preparation and proof dispatch) resolves credential and Pi-home denials,
 * so it runs under the environment the worker launches with: project and domain command_env
 * first, then the pool's.
 */
export function inWorkerLaunchEnvironment(
  run: Run,
  vars: SlotVars,
  project: ProjectVars,
): (command: string) => string {
  const domain = resolveEffectiveDomain(run.domain, vars.domain);
  return (command) => withProjectMachineEnv(command, vars, project.projectJson, project, domain);
}

/** The node's other slot checkouts, resolved as each slot's own launch resolves them. */
export async function resolvedSiblingRepos(vars: SlotVars): Promise<string[]> {
  return Promise.all(
    (await loadMachineSlots(vars.machine))
      .filter((slot) => slot.id !== vars.slotId)
      .map(async (slot) => (await loadSlotVars(slot.id)).remoteRepo),
  );
}

/** Farm config and state roots the worker boundary denies. */
export async function blindFarmPaths(vars: SlotVars) {
  const report = reportedFarmPaths(vars.machine);
  return report?.layout === 2
    ? report
    : isLocal(vars.host, vars.machine)
      ? currentFarmPaths('gateway')
      : legacyRemoteFarmPaths(vars.machineEnv, await farmslotDirectoryForSlot(vars));
}

/** Boundary fields a proof dispatch adds: sibling checkouts, farm roots, and the proof task layout. */
export async function proofBoundarySpec(
  run: Run,
  taskFile: string,
  vars: SlotVars,
  project: ProjectVars,
) {
  const taskRoot = path.join(vars.remoteRepo, resolveProjectTaskDirName(project.projectJson));
  const currentTask = path.join(
    taskRoot,
    path.basename(path.dirname(path.dirname(taskFile))),
    path.basename(path.dirname(taskFile)),
  );
  const paths = await blindFarmPaths(vars);
  return {
    siblingRepos: await resolvedSiblingRepos(vars),
    farmConfigRoots: [paths.pool, paths.state.runs, paths.projects],
    ...blindHostRoots(paths),
    proofBoundary: {
      taskRoot,
      currentTask,
      runtimeRoots: [path.join(vars.remoteRepo, await resolveProjectRuntimeDir(run.project))],
      deniedRoots: [
        getOrchestratorTaskRoot(run.project, project.projectJson),
        path.join(paths.projects, run.project, 'tasks'),
        paths.state.runs,
      ],
    },
  };
}
