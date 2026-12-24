import { type SlotVars, updateSlotStatus } from '../../core/index.js';
import { measureSlotRetention, retainWorkspaceCheckouts } from '../../fleet/nested-checkouts.js';
import { ParkedWorkError } from '../../host-services/parked-work.js';

interface NestedCheckoutContext {
  vars: SlotVars;
  runId?: string;
  step(name: string, detail: string): void;
  checkAborted(): void;
}

/** Runs one guarded Git operation of a prepare. */
export type RetainNestedCheckouts = <T>(operation: string, attempt: () => Promise<T>) => Promise<T>;

/**
 * A guarded Git command refuses to run while a nested checkout stands where the target's ignore
 * rules would hand it to `git clean`: an older base may not ignore a cache directory the current
 * one does (7f0496ff). The refusal names checkouts only when nothing has changed yet, so they are moved
 * aside as a release does (F310) and the operation runs once more. A second refusal stands.
 */
export function nestedCheckoutRetention(context: NestedCheckoutContext): RetainNestedCheckouts {
  const { vars, runId, step, checkAborted } = context;
  return async (operation, attempt) => {
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof ParkedWorkError) || !error.nestedCheckouts.length) throw error;
      checkAborted();
      const retained = await retainWorkspaceCheckouts(vars, error.nestedCheckouts, {
        reason: `prepare ${operation}`,
        ...(runId ? { runId } : {}),
      }).catch((cause: unknown) => {
        const detail = cause instanceof Error ? cause.message : String(cause);
        throw new ParkedWorkError('NESTED_WORKSPACE', `${error.message}. ${detail}`);
      });
      for (const { path, retainedAt } of retained)
        step(
          'branch',
          `Moved nested checkout ${path} aside to ${retainedAt}; nothing was deleted. Retrying ${operation}`,
        );
      await recordRetention(context);
      checkAborted();
      return attempt();
    }
  };
}

/** Fleet status shows what the slot retains; a failed measure does not undo the move. */
async function recordRetention({ vars, step }: NestedCheckoutContext): Promise<void> {
  try {
    await updateSlotStatus(vars.slotId, { retained: await measureSlotRetention(vars) });
  } catch (error) {
    step(
      'branch',
      `Retained checkouts were not counted: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
