import type { Run } from '@farmslot/protocol';
import { resolveEffectiveDomain } from '@farmslot/slot-config';

import { loadProjectVars, type SlotVars } from '../core/config.js';
import { withProjectMachineEnv } from '../core/project-env.js';

/** The slot's configured resource ports, which the worker boundary leaves reachable. */
export function slotResourcePorts(vars: SlotVars): Record<string, number> {
  return Object.fromEntries(
    Object.entries(vars.resourceVars)
      .filter(([name, value]) => (name === 'port' || name.endsWith('_port')) && value.trim())
      .map(([name, value]) => [name, Number(value)]),
  );
}

/**
 * Boundary preparation resolves credential and Pi-home denials, so it runs under the environment
 * the worker launches with: project and domain command_env first, then the pool's.
 */
export async function inWorkerLaunchEnvironment(
  run: Run,
  vars: SlotVars,
): Promise<(command: string) => string> {
  const project = await loadProjectVars(run.project);
  const domain = resolveEffectiveDomain(run.domain, vars.domain);
  return (command) => withProjectMachineEnv(command, vars, project.projectJson, project, domain);
}
