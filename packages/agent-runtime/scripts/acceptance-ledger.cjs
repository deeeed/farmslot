const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');

const { readJson } = require('./mark-io.cjs');

// Acceptance-criteria ledger (ADR-060; contract in docs/reference/agent-runtime.md
// and docs/reference/task-directory-contract.md).
//
// The engine derives schema-2 verdicts. This module transfers the selected engine
// ledger into the task namespace (a QA task merges its case executions by claim
// id); `farmslot-agent ac` only reads it. Retained
// schema-1 ledgers remain display input, never current completion proof. The ids
// come from task init in inputs/handoff.json; this module never invents one.
//
// Portable contract helpers are shared with protocol clients, including unbuilt slot scripts.

const HANDOFF_INPUT = path.join('inputs', 'handoff.json');
const {
  ACCEPTANCE_STATUS_ARTIFACT,
  ACCEPTANCE_REGISTRATION_INPUT,
  INHERITED_ACCEPTANCE_INPUT,
  ACCEPTANCE_VERDICTS,
  ACCEPTANCE_PROOF_MODES,
  ACCEPTANCE_CRITERION_ID_PATTERN,
  acceptanceCriterionId,
  acceptanceCriteriaMatch,
  acceptanceRowExecution,
  registeredAcceptanceCriteria,
  filterWorkerAcceptanceCriteria,
  validateAcceptanceStatusLedger,
  acceptanceCriteriaView,
  summarizeAcceptanceStatus,
  renderAcceptanceCoverage,
} = require('@farmslot/protocol/scripts/acceptance.mjs');

/** A refused command: the message is worker-facing, the code is the exit code. */
class AcceptanceRefusal extends Error {
  constructor(message, code = 1) {
    super(message);
    this.name = 'AcceptanceRefusal';
    this.code = code;
  }
}

let writer;

/**
 * The one task-ledger writer lives in @farmslot/recipe-runner beside the engine sync
 * that also uses it, resolved from the declared @farmslot/adapter-sdk package, which
 * declares recipe-runner. Only adapter-sdk's package.json is located, so its own
 * build output is not required. It loads on the first write, so the read paths here
 * (`ac list`, `./mark`) still run on @farmslot/protocol alone.
 */
function loadWriter() {
  const sdk = path.join('@farmslot', 'adapter-sdk', 'package.json');
  const manifest = (require.resolve.paths(sdk) ?? [])
    .map((dir) => path.join(dir, sdk))
    .find((file) => fs.existsSync(file));
  if (!manifest) throw new Error('@farmslot/adapter-sdk is not installed beside agent-runtime.');
  return createRequire(manifest)('@farmslot/recipe-runner/task-acceptance-ledger');
}

function write(name, args) {
  writer ??= loadWriter();
  try {
    return writer[name](...args);
  } catch (err) {
    if (!(err instanceof writer.TaskAcceptanceRefusal)) throw err;
    throw new AcceptanceRefusal(err.message, err.code);
  }
}

/** Write a valid schema-2 engine ledger; schema-1 ledgers are retained display only. */
const writeAcceptanceLedger = (...args) => write('writeAcceptanceLedger', args);
/** Transfer one engine execution with task-relative evidence (a QA task merges by claim id). */
const setDerivedClaims = (...args) => write('setDerivedClaims', args);
/** Transport one execution's engine claims (`claimsPath`) with evidence led by its trace. */
const transferEngineClaims = (...args) => write('transferEngineClaims', args);
/** Transport a complete failed QA case execution; other flows write nothing. */
const transferFailedCaseClaims = (...args) => write('transferFailedCaseClaims', args);
/** The retained package directory a task row came from, or null. */
const rowPackageDir = (...args) => write('rowPackageDir', args);

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function ledgerPath(taskDir) {
  return path.join(taskDir, ACCEPTANCE_STATUS_ARTIFACT);
}

/**
 * The criteria task init recorded, as `{ id, text }` in handoff order. An empty
 * array means this run has no acceptance criteria, so the ledger does not apply.
 */
function handoffAcceptanceCriteria(taskDir) {
  return criteriaFromHandoff(readJson(path.join(taskDir, HANDOFF_INPUT)), taskDir);
}

/** The `AC-<N>` list a parsed handoff carries; positions are the ids. */
function criteriaFromHandoff(handoff, taskDir) {
  const task = isRecord(handoff.task) ? handoff.task : {};
  const criteria = Array.isArray(task.acceptanceCriteria) ? task.acceptanceCriteria : [];
  const projection = taskDir ? readJson(path.join(taskDir, ACCEPTANCE_REGISTRATION_INPUT)) : {};
  if (Object.keys(projection).length) {
    if (projection.schemaVersion !== 1 || projection.registration?.runId !== handoff.attemptId)
      throw new AcceptanceRefusal(
        'acceptance registration belongs to another task or unsupported version',
      );
    return registeredAcceptanceCriteria(criteria, projection.registration);
  }
  if (handoff.executionTemplate?.firstSubtask === 'derive-acceptance')
    throw new AcceptanceRefusal(
      'acceptance registration transport is missing; restore it from the gateway',
    );
  return registeredAcceptanceCriteria(criteria);
}

function pendingInitialAcceptanceDerivation(taskDir) {
  const handoff = readJson(path.join(taskDir, HANDOFF_INPUT));
  if (handoff.executionTemplate?.firstSubtask !== 'derive-acceptance') return false;
  // Reading the registered list also checks task identity and projection version.
  handoffAcceptanceCriteria(taskDir);
  const projection = readJson(path.join(taskDir, ACCEPTANCE_REGISTRATION_INPUT));
  return !projection.registration?.units?.find(({ id }) => id === 'derive-acceptance')?.result;
}

/**
 * Same read, for the path that enforces the ledger. A missing handoff means no
 * criteria, as ENOENT does everywhere; anything else — unreadable file, invalid
 * JSON, a non-array `acceptanceCriteria` — refuses, because a task whose criteria
 * cannot be read has not proven them. The permissive reader above still serves
 * `ac list` / `ac render`, where a broken handoff is the CLI's own refusal.
 *
 * The gateway's terminal check applies the identical rule from the slot, so a
 * signal written around this engine cannot pass what `mark` refuses.
 */
function requireHandoffAcceptanceCriteria(taskDir) {
  let handoff;
  try {
    handoff = readJson(path.join(taskDir, HANDOFF_INPUT));
  } catch (err) {
    throw new AcceptanceRefusal(handoffReadRefusal(`invalid ${HANDOFF_INPUT}: ${err.message}`));
  }
  const task = isRecord(handoff.task) ? handoff.task : {};
  if (task.acceptanceCriteria !== undefined && !Array.isArray(task.acceptanceCriteria)) {
    throw new AcceptanceRefusal(
      handoffReadRefusal(`invalid ${HANDOFF_INPUT}: task.acceptanceCriteria must be an array`),
    );
  }
  // One parse: the handoff read above is the only one this path makes.
  return criteriaFromHandoff(handoff, taskDir);
}

/** PR completion checks worker-derived requirements; original ACs remain evidence. */
function workerAcceptanceCriteria(taskDir) {
  const criteria = requireHandoffAcceptanceCriteria(taskDir);
  const flow = readJson(path.join(taskDir, HANDOFF_INPUT)).flow;
  if (flow !== 'pr-complete') return criteria;
  const { registration } = readJson(path.join(taskDir, ACCEPTANCE_REGISTRATION_INPUT));
  return filterWorkerAcceptanceCriteria(criteria, registration, flow);
}

/** One message shape for a handoff the acceptance rule cannot read. */
function handoffReadRefusal(detail) {
  return (
    `cannot complete: ${detail}. The acceptance criteria (ADR-060) come from that file, so ` +
    `nothing can tell whether every criterion has a verdict. Restore ${HANDOFF_INPUT} from the ` +
    `orchestrator copy, then run ./mark complete again.`
  );
}

/** The stored ledger, or null when the run has not written one yet. */
function readAcceptanceLedger(taskDir) {
  const file = ledgerPath(taskDir);
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8');
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new AcceptanceRefusal(`${ACCEPTANCE_STATUS_ARTIFACT}: invalid JSON (${err.message})`);
  }
}

/** Every handoff criterion with its current verdict, or null when unrecorded. */
function acceptanceStatusList(taskDir) {
  const stored = readAcceptanceLedger(taskDir);
  const byId = new Map((stored?.criteria ?? []).map((entry) => [entry.id, entry]));
  return handoffAcceptanceCriteria(taskDir).map((criterion) => {
    const entry = byId.get(criterion.id);
    return {
      id: criterion.id,
      text: criterion.text,
      verdict: entry ? entry.verdict : null,
      ...(entry?.proofMode ? { proofMode: entry.proofMode } : {}),
      ...(entry?.evidenceClass ? { evidenceClass: entry.evidenceClass } : {}),
      evidence: entry?.evidence ?? [],
      recipeNodes: entry?.recipeNodes ?? [],
      ...(entry?.note ? { note: entry.note } : {}),
      updatedAt: entry?.updatedAt ?? null,
    };
  });
}

/**
 * Terminal-contract issues for the ledger: every registered criterion needs a
 * verdict, and `weak` or `missing` fails unless the flow's contract waives it
 * (`acceptance.allowWeak`). Returns an empty array when the run has no criteria.
 */
/** Validate the frozen version-1 reference against original rows only. */
function inheritedCriterionIdsForTask(taskDir, criteria, requireFresh = false) {
  const base = readJson(path.join(taskDir, 'inputs/worker-terminal-contract.json'));
  if (
    requireFresh ||
    base.acceptance?.requireFresh ||
    !fs.existsSync(path.join(taskDir, INHERITED_ACCEPTANCE_INPUT))
  )
    return new Set();
  const projection = readJson(path.join(taskDir, ACCEPTANCE_REGISTRATION_INPUT));
  const original = projection.registration?.original ?? criteria;
  let reference;
  let handoff;
  try {
    reference = readJson(path.join(taskDir, INHERITED_ACCEPTANCE_INPUT));
    handoff = readJson(path.join(taskDir, HANDOFF_INPUT));
  } catch (error) {
    throw new AcceptanceRefusal(`Inherited acceptance reference cannot be read: ${error.message}`);
  }
  if (
    !isRecord(reference) ||
    reference.schemaVersion !== 1 ||
    reference.source !== 'parent-run' ||
    typeof reference.childRunId !== 'string' ||
    !reference.childRunId ||
    typeof reference.project !== 'string' ||
    !reference.project ||
    handoff.flow !== 'pr-complete' ||
    reference.childRunId !== handoff.attemptId ||
    reference.project !== handoff.project ||
    typeof reference.parentRunId !== 'string' ||
    !reference.parentRunId ||
    reference.parentRunId === reference.childRunId ||
    typeof reference.headSha !== 'string' ||
    !/^[a-f0-9]{7,40}$/i.test(reference.headSha) ||
    typeof reference.ledgerHash !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(reference.ledgerHash) ||
    !acceptanceCriteriaMatch(original, reference.criteria)
  )
    throw new AcceptanceRefusal(
      'Inherited acceptance reference does not match this follow-up task.',
    );
  return new Set(reference.criteria.map(({ id }) => id));
}

function acceptanceContractIssues(taskDir, options = {}) {
  let criteria;
  try {
    criteria = requireHandoffAcceptanceCriteria(taskDir);
  } catch (err) {
    if (!(err instanceof AcceptanceRefusal)) throw err;
    return [err.message];
  }
  const projection = readJson(path.join(taskDir, ACCEPTANCE_REGISTRATION_INPUT));
  const pending = projection.registration?.units?.filter((unit) => !unit.result) ?? [];
  if (pending.length)
    return pending.map(
      (unit) =>
        `Acceptance derivation ${unit.id} is pending${unit.error ? `: ${unit.error}` : '; complete the source classification subtask'}.`,
    );
  if (criteria.length === 0) return [];
  const completion = readJson(path.join(taskDir, HANDOFF_INPUT)).flow === 'pr-complete';
  const known = new Set(criteria.map(({ id }) => id));
  if (completion) {
    criteria = workerAcceptanceCriteria(taskDir);
    if (!criteria.length) return [];
  }
  try {
    const inherited = inheritedCriterionIdsForTask(taskDir, criteria, options.requireFresh);
    criteria = criteria.filter(({ id }) => !inherited.has(id));
  } catch (error) {
    if (!(error instanceof AcceptanceRefusal)) throw error;
    return [error.message];
  }
  if (!criteria.length) return [];
  let stored;
  try {
    stored = readAcceptanceLedger(taskDir);
  } catch (err) {
    if (!(err instanceof AcceptanceRefusal)) throw err;
    return [err.message];
  }
  if (!stored) {
    return [
      `${ACCEPTANCE_STATUS_ARTIFACT} is missing but ${HANDOFF_INPUT} lists ${criteria.length} ` +
        'acceptance criteria. Run the task recipe with an eligible assertion for each criterion.',
    ];
  }
  if (stored.schemaVersion !== 2) {
    return [
      `${ACCEPTANCE_STATUS_ARTIFACT}: legacy schema-1 verdicts are display only. Run the task recipe to obtain schema-2 engine claims.`,
    ];
  }
  const issues = validateAcceptanceStatusLedger(stored);
  if (issues.length > 0) return issues;
  for (const entry of stored.criteria) {
    if (!known.has(entry.id) && ACCEPTANCE_CRITERION_ID_PATTERN.test(entry.id)) {
      issues.push(
        `${ACCEPTANCE_STATUS_ARTIFACT}: ${entry.id} is not an acceptance criterion of this task`,
      );
    }
  }
  const byId = new Map(stored.criteria.map((entry) => [entry.id, entry]));
  if (stored.criteria.some((entry) => entry.overrides !== undefined))
    issues.push(
      'Unverified local overrides require a canonical engine projection; they grant no review authority.',
    );
  for (const criterion of criteria) {
    const entry = byId.get(criterion.id);
    if (!entry) {
      issues.push(
        `${criterion.id} has no engine verdict. Run the task recipe with an eligible assertion for this criterion.`,
      );
      continue;
    }
    const retainedReviewEvidence =
      completion &&
      entry.verdict === 'awaiting-review' &&
      ['visual', 'mixed', 'review'].includes(entry.proofMode);
    if (
      (completion || options.deferClaimVerdicts !== true) &&
      !retainedReviewEvidence &&
      (entry.verdict === 'failed' ||
        entry.verdict === 'awaiting-review' ||
        (!options.allowWeak && (entry.verdict === 'missing' || entry.verdict === 'weak')))
    ) {
      issues.push(
        `${criterion.id} is ${entry.verdict}: run an eligible recipe assertion or request human evidence review.`,
      );
    }
  }
  return issues;
}

module.exports = {
  ACCEPTANCE_CRITERION_ID_PATTERN,
  acceptanceCriteriaView,
  ACCEPTANCE_PROOF_MODES,
  ACCEPTANCE_STATUS_ARTIFACT,
  ACCEPTANCE_VERDICTS,
  AcceptanceRefusal,
  acceptanceContractIssues,
  workerAcceptanceCriteria,
  acceptanceCriterionId,
  acceptanceRowExecution,
  acceptanceStatusList,
  handoffAcceptanceCriteria,
  pendingInitialAcceptanceDerivation,
  inheritedCriterionIdsForTask,
  requireHandoffAcceptanceCriteria,
  readAcceptanceLedger,
  renderAcceptanceCoverage,
  rowPackageDir,
  setDerivedClaims,
  summarizeAcceptanceStatus,
  transferEngineClaims,
  transferFailedCaseClaims,
  validateAcceptanceStatusLedger,
  writeAcceptanceLedger,
};
