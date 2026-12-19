import fs from 'node:fs';
import path from 'node:path';

import {
  digestRecipeDocument,
  type RecipeClaimDeclaration,
  sanitizeLatestValidRecipeRunPointer,
  validateRecipeRepairScope,
} from '@farmslot/protocol';

import { RecipeResolutionError } from './resolution-error.js';
import {
  resolvePathIfExists,
  summaryHasStopAfterNode,
  writeAtomicJson,
} from './task-acceptance-io.js';
import {
  assertEvidencePath,
  readTaskObject,
  registeredCriteriaFromHandoff,
  TaskAcceptanceRefusal,
  transferEngineClaims,
  transferFailedCaseClaims,
} from './task-acceptance-ledger.js';
import type { RecipeLogger, RecipeRunRequest, RecipeRunResult } from './types.js';

export { assertEvidencePath, TaskAcceptanceRefusal };

const HANDOFF_INPUT = path.join('inputs', 'handoff.json');

/** Resolve bound task dir from env unless unbound diagnostic mode is active. */
export function resolveBoundTaskDir(
  projectRoot: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (env.FARMSLOT_RECIPE_UNBOUND === '1') return null;
  const configured = env.RECIPE_TASK_DIR || env.FARMSLOT_TASK_DIR;
  if (!configured) return null;
  return path.isAbsolute(configured)
    ? path.resolve(configured)
    : path.resolve(projectRoot, configured);
}

/** Standard retained attempt directory under a bound task's artifacts folder. */
export function defaultBoundTaskArtifactsDir(taskDir: string): string {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/gu, '');
  return path.join(taskDir, 'artifacts', 'recipe-runs', `${stamp}-${process.pid}`);
}

/** True when `artifactsDir` sits under `<taskDir>/artifacts/recipe-runs/<attempt>`. */
export function isSelectableTaskAttemptDir(taskDir: string, artifactsDir: string): boolean {
  const artifactsRoot = resolvePathIfExists(path.join(taskDir, 'artifacts'));
  const attemptRoot = resolvePathIfExists(artifactsDir);
  const relative = path.relative(artifactsRoot, attemptRoot).split(path.sep).join('/');
  return (
    sanitizeLatestValidRecipeRunPointer({
      version: 1,
      relativeArtifactRoot: relative,
      updatedAt: new Date().toISOString(),
    }) !== null
  );
}

/** Load registered task acceptance criteria from `<taskDir>/inputs/handoff.json`, preserving `proofMode`. */
export function loadBoundTaskClaims(taskDir: string): RecipeClaimDeclaration[] | undefined {
  const handoffPath = path.join(taskDir, HANDOFF_INPUT);
  if (!fs.existsSync(handoffPath)) return undefined;
  const criteria = registeredCriteriaFromHandoff(readTaskObject(handoffPath), taskDir);
  return criteria.map(({ id, text, proofMode }) => ({
    id,
    claim: text,
    ...(proofMode ? { proofMode } : {}),
  }));
}

/**
 * Transfer a complete passing retained attempt's engine claims into `<taskDir>/artifacts/acceptance-status.json`
 * and advance `<taskDir>/artifacts/latest-valid-recipe-run.json`.
 * Claims are written before moving the pointer so both artifacts always name the same execution.
 * A complete failed QA case transfers its claims without moving the pointer.
 */
export function syncTaskAcceptanceLedger(
  taskDir: string,
  result: Pick<
    RecipeRunResult,
    'status' | 'claimsPath' | 'tracePath' | 'claims' | 'selectedClaims'
  > & { stopAfterNode?: string },
): boolean {
  if (!['pass', 'fail'].includes(result.status) || result.stopAfterNode !== undefined) return false;
  const artifactsDir = path.join(taskDir, 'artifacts');
  if (!fs.existsSync(artifactsDir)) return false;
  const realArtifacts = fs.realpathSync(artifactsDir);
  const realAttempt = fs.realpathSync(path.dirname(result.tracePath));
  if (summaryHasStopAfterNode(realAttempt)) return false;
  const relative = path.relative(realArtifacts, realAttempt).split(path.sep).join('/');
  const pointer = sanitizeLatestValidRecipeRunPointer({
    version: 1,
    relativeArtifactRoot: relative,
    updatedAt: new Date().toISOString(),
  });
  if (!pointer) return false;

  const hasHandoff = fs.existsSync(path.join(taskDir, HANDOFF_INPUT));
  const { claimsPath, tracePath, selectedClaims } = result;
  // In-memory claims stand in only when the engine wrote no claims package.
  const claims = fs.existsSync(claimsPath) ? undefined : result.claims;
  if (result.status === 'fail') {
    if (hasHandoff) transferFailedCaseClaims(taskDir, claimsPath, tracePath, claims);
    return false;
  }
  if (hasHandoff) transferEngineClaims(taskDir, claimsPath, tracePath, selectedClaims, claims);
  writeAtomicJson(path.join(realArtifacts, 'latest-valid-recipe-run.json'), pointer, 0o600);
  return true;
}

/** Resolve effective task claims when a caller binds RECIPE_TASK_DIR without passing claims explicitly. */
export function resolveEffectiveTaskClaims(
  request: Pick<RecipeRunRequest, 'claims' | 'taskAcceptance'>,
  projectRoot: string,
  artifactsDir: string,
  env: Record<string, string | undefined>,
): readonly RecipeClaimDeclaration[] | undefined {
  if (request.claims !== undefined) return request.claims;
  if (request.taskAcceptance === 'off' || request.taskAcceptance === 'host') return undefined;
  const taskDir = resolveBoundTaskDir(projectRoot, env);
  if (!taskDir || !isSelectableTaskAttemptDir(taskDir, artifactsDir)) return undefined;
  return loadBoundTaskClaims(taskDir);
}

/** Best-effort task ledger sync called at the end of a complete runner execution. */
export function maybeSyncTaskAcceptance(
  request: Pick<RecipeRunRequest, 'taskAcceptance' | 'stopAfterNode'>,
  projectRoot: string,
  env: Record<string, string | undefined>,
  result: RecipeRunResult,
  logger: RecipeLogger,
): void {
  if (request.taskAcceptance === 'off' || request.taskAcceptance === 'host') return;
  if (request.stopAfterNode !== undefined) return;
  const taskDir = resolveBoundTaskDir(projectRoot, env);
  if (!taskDir) return;
  try {
    syncTaskAcceptanceLedger(taskDir, result);
  } catch (error) {
    logger.error(
      `acceptance ledger: not written: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
  }
}

/** A repair is a complete execution of the full registration under a valid gateway scope. */
export function assertRecipeRepairRequest(request: RecipeRunRequest): void {
  const { scope, sourceRoots } = request.repairScope!;
  const validation = validateRecipeRepairScope(scope);
  const refuse = (message: string) => {
    throw new RecipeResolutionError(
      'RECIPE_REPAIR_SCOPE_INVALID',
      message,
      'run the repair recipe from its task while the gateway repair is active',
    );
  };
  if (validation.status !== 'valid')
    refuse(
      `Repair scope is invalid: ${validation.findings.map((finding) => finding.message).join(' ')}`,
    );
  if (request.stopAfterNode !== undefined) refuse('A repair must run its complete graph.');
  if (digestRecipeDocument(request.claims ?? null) !== digestRecipeDocument(scope.claims))
    refuse('A repair must keep the full task registration.');
  for (const source of scope.sources)
    if (!sourceRoots[source.recipeRunId])
      refuse(`Repair source ${source.recipeRunId} is not available to this task.`);
}
