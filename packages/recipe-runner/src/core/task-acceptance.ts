import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  ACCEPTANCE_CRITERION_ID_PATTERN,
  ACCEPTANCE_REGISTRATION_INPUT,
  ACCEPTANCE_STATUS_ARTIFACT,
  acceptanceCriteriaMatch,
  type AcceptanceCriterionRef,
  type AcceptanceRegistration,
  acceptanceRowExecution,
  type AcceptanceStatusLedger,
  digestRecipeDocument,
  INHERITED_ACCEPTANCE_INPUT,
  isRecord,
  type RecipeClaimDeclaration,
  type RecipeClaimEvidence,
  type RecipeClaimLedger,
  registeredAcceptanceCriteria,
  sanitizeLatestValidRecipeRunPointer,
  validateAcceptanceStatusLedger,
  validateRecipeRepairScope,
} from '@farmslot/protocol';

import { RecipeResolutionError } from './resolution-error.js';
import type { RecipeLogger, RecipeRunRequest, RecipeRunResult } from './types.js';

const HANDOFF_INPUT = path.join('inputs', 'handoff.json');
const TERMINAL_CONTRACT_INPUT = path.join('inputs', 'worker-terminal-contract.json');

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

/** Load registered task acceptance criteria from `<taskDir>/inputs/handoff.json`. */
export function loadBoundTaskClaims(taskDir: string): RecipeClaimDeclaration[] | undefined {
  const handoffPath = path.join(taskDir, HANDOFF_INPUT);
  if (!fs.existsSync(handoffPath)) return undefined;
  const handoff = readJsonObject(handoffPath);
  const criteria = registeredCriteriaFromHandoff(handoff, taskDir);
  return criteria.map(({ id, text }) => ({ id, claim: text }));
}

/**
 * Transfer a passing retained attempt's engine claims into `<taskDir>/artifacts/acceptance-status.json`
 * and advance `<taskDir>/artifacts/latest-valid-recipe-run.json`.
 * Claims are written before moving the pointer so both artifacts always name the same execution.
 */
export function syncTaskAcceptanceLedger(
  taskDir: string,
  result: Pick<
    RecipeRunResult,
    'status' | 'claimsPath' | 'tracePath' | 'claims' | 'selectedClaims'
  >,
): boolean {
  if (result.status !== 'pass') return false;
  const artifactsDir = path.join(taskDir, 'artifacts');
  if (!fs.existsSync(artifactsDir)) return false;
  const realArtifacts = fs.realpathSync(artifactsDir);
  const realAttempt = fs.realpathSync(path.dirname(result.tracePath));
  const relative = path.relative(realArtifacts, realAttempt).split(path.sep).join('/');
  const pointer = sanitizeLatestValidRecipeRunPointer({
    version: 1,
    relativeArtifactRoot: relative,
    updatedAt: new Date().toISOString(),
  });
  if (!pointer) return false;

  const handoffPath = path.join(taskDir, HANDOFF_INPUT);
  if (fs.existsSync(handoffPath)) {
    writeTaskDerivedClaims(taskDir, result);
  }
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

/** Best-effort task ledger sync called at the end of a passing runner execution. */
export function maybeSyncTaskAcceptance(
  request: Pick<RecipeRunRequest, 'taskAcceptance'>,
  projectRoot: string,
  env: Record<string, string | undefined>,
  result: RecipeRunResult,
  logger: RecipeLogger,
): void {
  if (request.taskAcceptance === 'off' || request.taskAcceptance === 'host') return;
  if (result.status !== 'pass') return;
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

function writeTaskDerivedClaims(
  taskDir: string,
  result: Pick<RecipeRunResult, 'claimsPath' | 'tracePath' | 'claims' | 'selectedClaims'>,
): void {
  const claims = (
    fs.existsSync(result.claimsPath)
      ? JSON.parse(fs.readFileSync(result.claimsPath, 'utf8'))
      : result.claims
  ) as RecipeClaimLedger;
  if (claims.schemaVersion !== 2) throw new Error('Derived claims require schema 2.');
  const packageRoot = path.dirname(result.claimsPath);
  const realTask = fs.realpathSync(taskDir);
  const selected = (result.selectedClaims ?? claims.criteria) as RecipeClaimEvidence[];
  const criteria = selected.map((claim) => ({
    ...claim,
    evidence: [
      ...new Set([
        result.tracePath,
        ...claim.evidence.map((file) => path.resolve(packageRoot, file)),
      ]),
    ]
      .map((file) => taskRelativePath(realTask, file))
      .filter((file): file is string => file !== null),
  }));

  const handoff = readJsonObject(path.join(taskDir, HANDOFF_INPUT));
  const registered = registeredCriteriaFromHandoff(handoff, taskDir);
  const inherited = inheritedCriterionIds(taskDir, handoff, registered);
  for (const criterion of registered) {
    const entry = criteria.find((item) => item.id === criterion.id);
    if (!entry && inherited.has(criterion.id)) continue;
    if (
      !entry ||
      entry.text !== criterion.text ||
      (criterion.proofMode && entry.proofMode !== criterion.proofMode)
    ) {
      throw new Error(`Engine claim ${criterion.id} does not match the registered task.`);
    }
  }
  for (const entry of criteria) {
    if (
      ACCEPTANCE_CRITERION_ID_PATTERN.test(entry.id) &&
      !registered.some((criterion) => criterion.id === entry.id)
    ) {
      throw new Error(`Unknown task claim ${entry.id}.`);
    }
  }

  const nextLedger: RecipeClaimLedger =
    handoff.flow === 'qa'
      ? mergeQaCaseClaims(taskDir, registered, { ...claims, criteria })
      : { ...claims, criteria };
  const issues = validateAcceptanceStatusLedger(nextLedger);
  if (issues.length > 0) {
    throw new Error(
      `refusing to write an invalid ${ACCEPTANCE_STATUS_ARTIFACT}:\n- ${issues.join('\n- ')}`,
    );
  }
  writeAtomicJson(path.join(taskDir, ACCEPTANCE_STATUS_ARTIFACT), nextLedger, 0o644);
}

function registeredCriteriaFromHandoff(
  handoff: Record<string, unknown>,
  taskDir: string,
): AcceptanceCriterionRef[] {
  const task = isRecord(handoff.task) ? handoff.task : {};
  const criteria = Array.isArray(task.acceptanceCriteria) ? task.acceptanceCriteria : [];
  const registrationPath = path.join(taskDir, ACCEPTANCE_REGISTRATION_INPUT);
  if (fs.existsSync(registrationPath)) {
    const projection = readJsonObject(registrationPath);
    const registration = parseAcceptanceRegistration(projection.registration);
    if (projection.schemaVersion !== 1 || registration?.runId !== handoff.attemptId) {
      throw new Error('acceptance registration belongs to another task or unsupported version');
    }
    return registeredAcceptanceCriteria(criteria, registration);
  }
  const template = isRecord(handoff.executionTemplate) ? handoff.executionTemplate : undefined;
  if (template?.firstSubtask === 'derive-acceptance') {
    throw new Error('acceptance registration transport is missing; restore it from the gateway');
  }
  return registeredAcceptanceCriteria(criteria);
}

function inheritedCriterionIds(
  taskDir: string,
  handoff: Record<string, unknown>,
  registered: AcceptanceCriterionRef[],
): Set<string> {
  const inheritedPath = path.join(taskDir, INHERITED_ACCEPTANCE_INPUT);
  if (!fs.existsSync(inheritedPath)) return new Set();
  const contractPath = path.join(taskDir, TERMINAL_CONTRACT_INPUT);
  const contract = fs.existsSync(contractPath) ? readJsonObject(contractPath) : {};
  const acceptance = isRecord(contract.acceptance) ? contract.acceptance : undefined;
  if (acceptance?.requireFresh) return new Set();
  const registrationPath = path.join(taskDir, ACCEPTANCE_REGISTRATION_INPUT);
  const projection = fs.existsSync(registrationPath) ? readJsonObject(registrationPath) : {};
  const reg = isRecord(projection.registration) ? projection.registration : undefined;
  const original = Array.isArray(reg?.original)
    ? (reg.original as AcceptanceCriterionRef[])
    : registered;
  const reference = readJsonObject(inheritedPath);
  if (
    reference.schemaVersion !== 1 ||
    reference.source !== 'parent-run' ||
    handoff.flow !== 'pr-complete' ||
    reference.childRunId !== handoff.attemptId ||
    reference.project !== handoff.project ||
    typeof reference.parentRunId !== 'string' ||
    !reference.parentRunId ||
    reference.parentRunId === reference.childRunId ||
    typeof reference.headSha !== 'string' ||
    !/^[a-f0-9]{7,40}$/iu.test(reference.headSha) ||
    typeof reference.ledgerHash !== 'string' ||
    !/^[a-f0-9]{64}$/iu.test(reference.ledgerHash) ||
    !Array.isArray(reference.criteria) ||
    !acceptanceCriteriaMatch(original, reference.criteria as AcceptanceCriterionRef[])
  ) {
    throw new Error('Inherited acceptance reference does not match this follow-up task.');
  }
  return new Set((reference.criteria as AcceptanceCriterionRef[]).map((criterion) => criterion.id));
}

function mergeQaCaseClaims(
  taskDir: string,
  registered: AcceptanceCriterionRef[],
  claims: RecipeClaimLedger,
): RecipeClaimLedger {
  const ledgerFile = path.join(taskDir, ACCEPTANCE_STATUS_ARTIFACT);
  let stored: AcceptanceStatusLedger | null = null;
  if (fs.existsSync(ledgerFile)) {
    try {
      stored = JSON.parse(fs.readFileSync(ledgerFile, 'utf8')) as AcceptanceStatusLedger;
    } catch {
      // Unreadable stored ledger holds no valid rows; replace it with the current execution.
      stored = null;
    }
  }
  type QaClaimRow = RecipeClaimEvidence & { recipeRunId?: string };
  const kept = new Map<string, QaClaimRow>();
  if (stored?.schemaVersion === 2 && validateAcceptanceStatusLedger(stored).length === 0) {
    for (const row of stored.criteria) {
      const registration = registered.find(({ id }) => id === row.id);
      if (ACCEPTANCE_CRITERION_ID_PATTERN.test(row.id) && registration?.text !== row.text) continue;
      const execution = acceptanceRowExecution(stored, row);
      if (
        !execution ||
        !row.evidence.every((file) => fs.existsSync(path.join(taskDir, file))) ||
        !rowPackageMatches(taskDir, row.evidence, execution)
      ) {
        continue;
      }
      kept.set(row.id, { ...(row as RecipeClaimEvidence), recipeRunId: execution });
    }
  }
  const merged: QaClaimRow[] = claims.criteria.map((row) =>
    row.recipeNodes.length === 0 && kept.has(row.id)
      ? kept.get(row.id)!
      : { ...row, recipeRunId: claims.recipeRunId },
  );
  const seen = new Set(merged.map(({ id }) => id));
  for (const row of kept.values()) {
    if (!seen.has(row.id)) merged.push(row);
  }
  return { ...claims, criteria: merged };
}

function rowPackageMatches(
  taskDir: string,
  evidence: readonly string[],
  execution: string,
): boolean {
  for (const file of evidence) {
    if (path.posix.basename(file) !== 'trace.json') continue;
    const candidate = path.join(taskDir, path.posix.dirname(file), 'acceptance-status.json');
    if (!fs.existsSync(candidate)) continue;
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (isRecord(parsed) && parsed.recipeRunId === execution) return true;
    } catch {
      // Non-JSON or unreadable candidate does not match this execution.
      continue;
    }
  }
  return false;
}

function taskRelativePath(realTask: string, file: string): string | null {
  if (!fs.existsSync(file)) return null;
  const relative = path.relative(realTask, fs.realpathSync(file));
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return null;
  }
  return relative.split(path.sep).join('/');
}

function resolvePathIfExists(target: string): string {
  const resolved = path.resolve(target);
  return fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
}

function parseAcceptanceRegistration(value: unknown): AcceptanceRegistration | undefined {
  if (!isRecord(value)) return undefined;
  if (
    value.schemaVersion !== 1 ||
    typeof value.runId !== 'string' ||
    typeof value.revision !== 'number' ||
    !isRecord(value.intake) ||
    !Array.isArray(value.original) ||
    !Array.isArray(value.derived) ||
    !Array.isArray(value.units)
  ) {
    return undefined;
  }
  const intake = value.intake;
  if (
    intake.provider !== 'github' ||
    typeof intake.repository !== 'string' ||
    typeof intake.prNumber !== 'number' ||
    typeof intake.headSha !== 'string' ||
    typeof intake.capturedAt !== 'string'
  ) {
    return undefined;
  }
  return {
    schemaVersion: 1,
    runId: value.runId,
    revision: value.revision,
    intake: {
      provider: 'github',
      repository: intake.repository,
      prNumber: intake.prNumber,
      headSha: intake.headSha,
      capturedAt: intake.capturedAt,
    },
    original: value.original,
    derived: value.derived,
    units: value.units,
  };
}

function readJsonObject(filePath: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!isRecord(parsed)) throw new Error(`Expected JSON object in ${filePath}`);
  return parsed;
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

function writeAtomicJson(destination: string, value: unknown, mode: number): void {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode });
    fs.renameSync(temporary, destination);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}
