import type { Run } from '@farmslot/protocol';

import type { loadSlotVars } from '../core/config.js';

import {
  captureReviewDeltaSnapshot,
  captureReviewSnapshot,
  execReadOnlyReviewProbe,
} from './snapshots.js';

/**
 * The change a re-review checks. A blind eval trial's worker must not commit, so while HEAD is
 * still the trial's base that change is the working tree: the same contribution against the base
 * the trial's first and final outputs are captured from. Every other re-review, and a trial whose
 * HEAD moved, gets the committed delta since the last reviewed head.
 */
export async function captureRereviewSnapshot(
  run: Pick<Run, 'engineState'>,
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  taskDir: string,
  loopNumber: number,
  artifactScope: string | null | undefined,
  range: Parameters<typeof captureReviewDeltaSnapshot>[4],
): ReturnType<typeof captureReviewDeltaSnapshot> {
  const blindBaseSha = run.engineState?.evalExperiment?.blind?.baseSha;
  if (blindBaseSha) {
    const head = await execReadOnlyReviewProbe(vars, 'git rev-parse HEAD', { timeout: 10_000 });
    if (head.exitCode !== 0)
      throw new Error(`Review head is unavailable: ${head.stderr || head.stdout}`);
    if (head.stdout.trim() === blindBaseSha) {
      const captured = await captureReviewSnapshot(vars, taskDir, loopNumber, artifactScope, {
        committedBaseSha: blindBaseSha,
        committedHeadSha: blindBaseSha,
        workingTree: true,
      });
      return { ...captured, comparedRanges: [`${blindBaseSha}..${blindBaseSha}`] };
    }
  }
  return captureReviewDeltaSnapshot(vars, taskDir, loopNumber, artifactScope, range);
}
