// Reads that depend on the project configuration a machine's own sources would give a planned run.
import { withProjectSources } from '@farmslot/slot-config';

import type { RunCreateInternalOptions } from '../methods/run/create-types.js';

import { projectContext, sourceAuthority } from './runtime.js';

/** Runs a read under the sources one machine would execute a planned run with. */
export type MachineSources = <T>(machine: string, read: () => Promise<T>) => Promise<T>;

/** Undefined without a source authority: every machine then shares the gateway's configuration. */
export function machineSources(
  project: string,
  planning: Pick<RunCreateInternalOptions, 'sourceCreationRunId' | 'sourceCreationPins'>,
): MachineSources | undefined {
  if (!sourceAuthority()) return undefined;
  const { sourceCreationRunId: runId, sourceCreationPins } = planning;
  return async (nodeId, read) =>
    withProjectSources(
      await projectContext(project, { nodeId, ...(runId ? { runId } : {}) }, sourceCreationPins),
      read,
    );
}
