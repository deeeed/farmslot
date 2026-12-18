import fs from 'node:fs';
import path from 'node:path';

import type {
  AcceptanceCriterionRef,
  RecipeClaimEvidence,
  RecipeClaimLedger,
} from '@farmslot/protocol';
// The portable contract alone: worker scripts load this module on every `./mark`.
import {
  ACCEPTANCE_CRITERION_ID_PATTERN,
  ACCEPTANCE_REGISTRATION_INPUT,
  ACCEPTANCE_STATUS_ARTIFACT,
  acceptanceCriteriaMatch,
  acceptanceRowExecution,
  INHERITED_ACCEPTANCE_INPUT,
  registeredAcceptanceCriteria,
  validateAcceptanceStatusLedger,
} from '@farmslot/protocol/scripts/acceptance.mjs';

import {
  assertEvidencePath,
  isEnoentError,
  isRecipeClaimLedger,
  isRecord,
  isValidInheritedReference,
  parseClaimLedger,
  readJsonValue,
  TaskAcceptanceRefusal,
  taskRelativePath,
  writeAtomicJson,
} from './task-acceptance-io.js';

// The one task acceptance-ledger writer (ADR-060). The engine sync in this package
// and the worker scripts in `@farmslot/agent-runtime/scripts/acceptance-ledger.cjs`
// both transfer engine claims through these functions.

export { assertEvidencePath, TaskAcceptanceRefusal };

const HANDOFF_INPUT = path.join('inputs', 'handoff.json');
const TERMINAL_CONTRACT_INPUT = path.join('inputs', 'worker-terminal-contract.json');

type QaClaimRow = RecipeClaimEvidence & { recipeRunId?: string };

/** A task-dir JSON object; an absent file reads as `{}`, like every task-dir reader. */
export function readTaskObject(file: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = readJsonValue(file);
  } catch (error) {
    if (isEnoentError(error)) return {};
    throw error;
  }
  if (!isRecord(value)) throw new Error(`Expected JSON object in ${file}`);
  return value;
}

/** The registered `AC-<N>` list a parsed handoff carries, `proofMode` included. */
export function registeredCriteriaFromHandoff(
  handoff: Record<string, unknown>,
  taskDir: string,
): AcceptanceCriterionRef[] {
  const task = isRecord(handoff.task) ? handoff.task : {};
  const criteria = Array.isArray(task.acceptanceCriteria) ? task.acceptanceCriteria : [];
  const projection = readTaskObject(path.join(taskDir, ACCEPTANCE_REGISTRATION_INPUT));
  if (Object.keys(projection).length > 0) {
    const { registration } = projection;
    if (
      projection.schemaVersion !== 1 ||
      !isRecord(registration) ||
      registration.runId !== handoff.attemptId
    ) {
      throw new TaskAcceptanceRefusal(
        'acceptance registration belongs to another task or unsupported version',
      );
    }
    return registeredAcceptanceCriteria(criteria, registration);
  }
  const template = isRecord(handoff.executionTemplate) ? handoff.executionTemplate : undefined;
  if (template?.firstSubtask === 'derive-acceptance') {
    throw new TaskAcceptanceRefusal(
      'acceptance registration transport is missing; restore it from the gateway',
    );
  }
  return registeredAcceptanceCriteria(criteria);
}

/** Ids a qualified frozen parent reference already proves for this follow-up task. */
function inheritedCriterionIds(
  taskDir: string,
  criteria: readonly AcceptanceCriterionRef[],
  requireFresh = false,
): Set<string> {
  const contract = readTaskObject(path.join(taskDir, TERMINAL_CONTRACT_INPUT));
  const acceptance = isRecord(contract.acceptance) ? contract.acceptance : {};
  if (
    requireFresh ||
    acceptance.requireFresh ||
    !fs.existsSync(path.join(taskDir, INHERITED_ACCEPTANCE_INPUT))
  ) {
    return new Set();
  }
  const projection = readTaskObject(path.join(taskDir, ACCEPTANCE_REGISTRATION_INPUT));
  const registration = isRecord(projection.registration) ? projection.registration : {};
  const original = Array.isArray(registration.original) ? registration.original : criteria;
  let reference: unknown;
  let handoff: unknown;
  try {
    reference = readJsonValue(path.join(taskDir, INHERITED_ACCEPTANCE_INPUT));
    handoff = readJsonValue(path.join(taskDir, HANDOFF_INPUT));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new TaskAcceptanceRefusal(`Inherited acceptance reference cannot be read: ${detail}`);
  }
  if (
    !isRecord(reference) ||
    !isRecord(handoff) ||
    !isValidInheritedReference(reference, handoff) ||
    !Array.isArray(reference.criteria) ||
    !acceptanceCriteriaMatch(original, reference.criteria)
  ) {
    throw new TaskAcceptanceRefusal(
      'Inherited acceptance reference does not match this follow-up task.',
    );
  }
  return new Set(
    reference.criteria.flatMap((row) =>
      isRecord(row) && typeof row.id === 'string' ? [row.id] : [],
    ),
  );
}

/** The stored ledger as parsed JSON, or null when the run has not written one yet. */
function readAcceptanceLedger(taskDir: string): unknown {
  const file = path.join(taskDir, ACCEPTANCE_STATUS_ARTIFACT);
  if (!fs.existsSync(file)) return null;
  try {
    return readJsonValue(file);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new TaskAcceptanceRefusal(
      `${ACCEPTANCE_STATUS_ARTIFACT}: invalid JSON (${error.message})`,
    );
  }
}

/** Write a valid schema-2 engine ledger; schema-1 ledgers are retained display only. */
export function writeAcceptanceLedger(taskDir: string, ledger: unknown): void {
  if (!isRecord(ledger) || ledger.schemaVersion !== 2) {
    throw new TaskAcceptanceRefusal(
      'Only schema-2 engine claims may be written; schema-1 ledgers are retained display only.',
    );
  }
  const issues = validateAcceptanceStatusLedger(ledger);
  if (issues.length > 0) {
    throw new TaskAcceptanceRefusal(
      `refusing to write an invalid ${ACCEPTANCE_STATUS_ARTIFACT}:\n- ${issues.join('\n- ')}`,
    );
  }
  writeAtomicJson(path.join(taskDir, ACCEPTANCE_STATUS_ARTIFACT), ledger, 0o644);
}

/**
 * Transfer one engine-owned execution whose evidence is already task-relative.
 * Never aggregate sibling attempts of one recipe; a QA task merges by claim id.
 */
export function setDerivedClaims(taskDir: string, value: unknown): RecipeClaimLedger {
  const claims = parseClaimLedger(value);
  const handoff = readTaskObject(path.join(taskDir, HANDOFF_INPUT));
  const registered = registeredCriteriaFromHandoff(handoff, taskDir);
  const inherited = inheritedCriterionIds(taskDir, registered);
  for (const criterion of registered) {
    const claim = claims.criteria.find((entry) => entry.id === criterion.id);
    if (!claim && inherited.has(criterion.id)) continue;
    if (
      !claim ||
      claim.text !== criterion.text ||
      (criterion.proofMode && claim.proofMode !== criterion.proofMode)
    ) {
      throw new TaskAcceptanceRefusal(
        `Engine claim ${criterion.id} does not match the registered task.`,
      );
    }
  }
  for (const claim of claims.criteria) {
    if (
      ACCEPTANCE_CRITERION_ID_PATTERN.test(claim.id) &&
      !registered.some((entry) => entry.id === claim.id)
    ) {
      throw new TaskAcceptanceRefusal(`Unknown task claim ${claim.id}.`);
    }
    for (const file of claim.evidence) assertEvidencePath(taskDir, file);
  }
  const ledger = handoff.flow === 'qa' ? mergeCaseClaims(taskDir, registered, claims) : claims;
  writeAcceptanceLedger(taskDir, ledger);
  return ledger;
}

/**
 * Transport one execution's engine claims with task-relative evidence led by its
 * trace. A repair passes the engine-selected rows; retained rows keep their verdicts.
 * `claims` stands in for `claimsPath` only when the engine wrote no package file.
 */
export function transferEngineClaims(
  taskDir: string,
  claimsPath: string,
  tracePath: string,
  selectedClaims?: readonly RecipeClaimEvidence[],
  claims: RecipeClaimLedger = parseClaimLedger(readJsonValue(claimsPath)),
): RecipeClaimEvidence[] {
  const root = path.dirname(claimsPath);
  const realTask = fs.realpathSync(taskDir);
  const criteria = (selectedClaims ?? claims.criteria).map((claim) => ({
    ...claim,
    evidence: [...new Set([tracePath, ...claim.evidence.map((file) => path.resolve(root, file))])]
      .map((file) => taskRelativePath(realTask, file))
      .filter((file): file is string => file !== null),
  }));
  setDerivedClaims(taskDir, { ...claims, criteria });
  return criteria;
}

/**
 * The retained package a task row came from: the directory of its transported
 * trace whose engine claims still name the row's execution, or null.
 */
export function rowPackageDir(
  taskDir: string,
  row: { evidence?: readonly string[] },
  execution: string | undefined,
): string | null {
  for (const file of row.evidence ?? []) {
    if (path.posix.basename(file) !== 'trace.json') continue;
    const dir = path.join(taskDir, path.posix.dirname(file));
    let claims: unknown;
    try {
      claims = readJsonValue(path.join(dir, 'acceptance-status.json'));
    } catch (error) {
      // A directory without readable engine claims is not a package of this row.
      if (isEnoentError(error) || error instanceof SyntaxError) continue;
      throw error;
    }
    if (isRecord(claims) && claims.recipeRunId === execution) return dir;
  }
  return null;
}

/**
 * One QA ledger keyed by claim id. A row the new execution addresses (a selected
 * node proves it) replaces the stored row; every other stored row keeps the case
 * execution it came from, so the gate can bind it to that case's package.
 */
function mergeCaseClaims(
  taskDir: string,
  registered: readonly AcceptanceCriterionRef[],
  claims: RecipeClaimLedger,
): RecipeClaimLedger {
  let stored: unknown;
  try {
    stored = readAcceptanceLedger(taskDir);
  } catch (error) {
    // An unreadable stored ledger holds no row to keep; this execution replaces it.
    if (!(error instanceof TaskAcceptanceRefusal)) throw error;
    stored = null;
  }
  const kept = new Map<string, QaClaimRow>();
  if (isRecipeClaimLedger(stored) && validateAcceptanceStatusLedger(stored).length === 0) {
    const rows: readonly QaClaimRow[] = stored.criteria;
    for (const row of rows) {
      const registration = registered.find(({ id }) => id === row.id);
      if (ACCEPTANCE_CRITERION_ID_PATTERN.test(row.id) && registration?.text !== row.text) continue;
      const execution = acceptanceRowExecution(stored, row);
      // A row whose evidence is gone, or whose case directory now holds another
      // execution, has nothing left to bind; the new row stands.
      if (
        !execution ||
        !row.evidence.every((file) => fs.existsSync(path.join(taskDir, file))) ||
        !rowPackageDir(taskDir, row, execution)
      ) {
        continue;
      }
      kept.set(row.id, { ...row, recipeRunId: execution });
    }
  }
  const criteria: QaClaimRow[] = claims.criteria.map(
    (row) =>
      (row.recipeNodes.length === 0 && kept.get(row.id)) || {
        ...row,
        recipeRunId: claims.recipeRunId,
      },
  );
  const ids = new Set(criteria.map(({ id }) => id));
  for (const row of kept.values()) if (!ids.has(row.id)) criteria.push(row);
  return { ...claims, criteria };
}
