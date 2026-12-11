import { isTerminalRunStatus, type Run } from '@farmslot/protocol';

import { assertSafeRunId } from './safe-paths.js';

/**
 * A mirror keeps the run id and writable status, so an unfinished capsule trial without
 * its frozen recipe library binding would resolve a new arm on this gateway's config.
 */
export function assertMirrorableRun(run: Run): void {
  assertSafeRunId(run.id);
  const blind = run.engineState?.evalExperiment?.blind;
  if (
    blind?.isolation &&
    blind.executionPolicy !== 'normal-slot' &&
    !blind.isolation.recipeLibraryBinding &&
    !isTerminalRunStatus(run.status)
  ) {
    throw new Error(
      `mirror import refused: blind trial ${run.id} has no frozen recipe library binding, so continuing it here could switch its library arm — import it with seed or reference-only`,
    );
  }
}
