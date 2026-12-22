// Reads and commands under the project sources a machine would give a planned run.
import { withProjectSources } from '@farmslot/slot-config';

import type { RunCreateInternalOptions } from '../methods/run/create-types.js';

import { nodeMaterialization, projectContext, sourceAuthority } from './runtime.js';

type InMachine = <T>(machine: string, operation: () => Promise<T>) => Promise<T>;

export interface MachineSources {
  /** Reads the machine's project configuration; the machine itself is not contacted. */
  read: InMachine;
  /** Runs commands on the machine, from the copy of those sources the node itself attests. */
  execute: InMachine;
}

/** Undefined without a source authority: every machine then shares the gateway's configuration. */
export function machineSources(
  project: string,
  planning: Pick<RunCreateInternalOptions, 'sourceCreationRunId' | 'sourceCreationPins'> = {},
): MachineSources | undefined {
  if (!sourceAuthority()) return undefined;
  const { sourceCreationRunId: runId, sourceCreationPins } = planning;
  const context = (nodeId: string) =>
    projectContext(project, { nodeId, ...(runId ? { runId } : {}) }, sourceCreationPins);
  return {
    read: async (machine, operation) => withProjectSources(await context(machine), operation),
    execute: async (machine, operation) => {
      const sources = await context(machine);
      const execution = await nodeMaterialization(machine, sources.materialization.lock);
      return withProjectSources({ ...sources, execution }, operation);
    },
  };
}
