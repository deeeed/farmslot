import path from 'node:path';

import type { Run } from '@farmslot/protocol';
import { currentFarmPaths, legacyRemoteFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { reportedFarmPaths, resolveEffectiveDomain } from '@farmslot/slot-config';

import type {
  NodeCaptureHelperFact,
  NodeParityRequest,
} from '../../../../scripts/lib/node-parity-probe.mjs';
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
import { getNode } from '../fleet/machine-registry.js';
import { loadNodeProgram, runNodeProgram } from '../host-services/node-program.js';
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

const nodeParityProbe = loadNodeProgram(
  new URL('../../../../scripts/lib/node-parity-probe.mjs', import.meta.url),
);

/**
 * The capture-helper file the node service runs, read inside that service (its launchd
 * CAPTURE_HELPER_PATH, then its install's resolver), which a tmux pane's environment may not
 * carry. Preparation links it into the trial's `bin`. Absent when the node runs none.
 */
export async function nodeCaptureHelper(vars: SlotVars): Promise<{ captureHelper?: string }> {
  const request: NodeParityRequest = {
    nodeBins: {},
    nodeRoot: getNode(vars.machine)?.farmPaths?.code.node,
    captureHelperOnly: true,
  };
  const { captureHelperPath } = await runNodeProgram<NodeCaptureHelperFact>(
    vars,
    nodeParityProbe,
    request,
    { timeout: 30_000, inNodeService: true },
  );
  return captureHelperPath ? { captureHelper: captureHelperPath } : {};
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

/**
 * Boundary fields a proof dispatch adds: the host roots its Pi home must stay outside of, and the
 * proof task layout whose admitted inputs are frozen. Proof workers launch without Seatbelt.
 */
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
