import { createRequire } from 'node:module';
import path from 'node:path';

import { recordRecipeAttemptSelection } from '@farmslot/agent-runtime/scripts/retained-recipe-attempt.cjs';
import type {
  AcceptanceProofMode,
  RecipeClaimDeclaration,
  RecipeClaimEvidence,
} from '@farmslot/protocol';
import { isSelectableTaskAttemptDir, type RecipeRunResult } from '@farmslot/recipe-runner';

interface TaskAcceptanceTransport {
  requireHandoffAcceptanceCriteria(
    taskDir: string,
  ): Array<{ id: string; text: string; proofMode?: AcceptanceProofMode }>;
  transferEngineClaims(
    taskDir: string,
    claimsPath: string,
    tracePath: string,
    selectedClaims?: readonly RecipeClaimEvidence[],
  ): unknown;
  transferFailedCaseClaims(taskDir: string, claimsPath: string, tracePath: string): boolean;
}
const require = createRequire(import.meta.url);
const taskAcceptance =
  require('@farmslot/agent-runtime/scripts/acceptance-ledger.cjs') as TaskAcceptanceTransport;

/** The bound task's registered criteria as engine claim declarations. */
export function taskClaims(taskDir: string): RecipeClaimDeclaration[] {
  return taskAcceptance
    .requireHandoffAcceptanceCriteria(taskDir)
    .map(({ id, text, proofMode }) => ({ id, claim: text, ...(proofMode ? { proofMode } : {}) }));
}

/**
 * Transfer a complete execution retained under the task: a pass becomes the selected
 * attempt; a failed QA case stands against its criteria without being selected.
 */
export function recordTaskExecution(
  taskDir: string,
  result: Pick<RecipeRunResult, 'status' | 'claimsPath' | 'tracePath' | 'selectedClaims'>,
): void {
  const attemptDir = path.dirname(result.tracePath);
  if (!isSelectableTaskAttemptDir(taskDir, attemptDir)) return;
  if (result.status === 'fail') {
    try {
      taskAcceptance.transferFailedCaseClaims(taskDir, result.claimsPath, result.tracePath);
    } catch (error) {
      // The failed run's own result is the primary outcome; a refused ledger transfer
      // must not replace it with an exception. The ledger keeps its previous rows.
      console.error(
        `acceptance ledger: failed case not recorded: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      );
    }
  } else if (result.status === 'pass') {
    taskAcceptance.transferEngineClaims(
      taskDir,
      result.claimsPath,
      result.tracePath,
      result.selectedClaims,
    );
    recordRecipeAttemptSelection(taskDir, attemptDir);
  }
}
