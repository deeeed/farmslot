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
  acceptanceRowExecution,
  validateAcceptanceStatusLedger,
  weakestEvidenceClass,
} from '@farmslot/protocol/scripts/acceptance.mjs';

import {
  isEnoentError,
  isRecipeClaimLedger,
  isRecord,
  readJsonValue,
  taskRelativePath,
} from './task-acceptance-io.js';

// A QA task proves one criterion with several case executions. The task ledger keeps
// one row per criterion, so that row aggregates every retained case. A failed case
// blocks the criterion whatever order the cases ran in, and the row's evidence names
// each contributing case trace so the next merge can rebuild them from their packages.

export type QaClaimRow = RecipeClaimEvidence & { recipeRunId?: string };

type CaseOutcome = 'product-failure' | 'infra-error' | 'incomplete' | 'proven';

interface CaseExecution {
  /** Task-relative package directory, `artifacts/recipe-runs/<attempt>`. */
  dir: string;
  recipeRunId: string;
  /** Same recipe and parameters: a later execution of it supersedes this one. */
  identity: string | null;
  rows: Map<string, QaClaimRow>;
  /** Trace entries and run-level infrastructure error, read once per merge. */
  run?: { entries: unknown[]; infraError: boolean };
}

const INFRA_CAUSES = new Set(['harness', 'environment']);
const RANK: Record<CaseOutcome, number> = {
  proven: 1,
  incomplete: 2,
  'infra-error': 3,
  'product-failure': 4,
};
const LABEL: Record<CaseOutcome, string> = {
  proven: 'proven',
  incomplete: 'incomplete proof',
  'infra-error': 'infrastructure error',
  'product-failure': 'product failure',
};

function readOptionalJson(file: string): unknown {
  try {
    return readJsonValue(file);
  } catch (error) {
    // An absent or torn package file carries no case data; the case is skipped.
    if (isEnoentError(error) || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** The package directory of a task-relative `.../trace.json`, or null. */
function traceDir(file: string): string | null {
  return path.posix.basename(file) === 'trace.json' ? path.posix.dirname(file) : null;
}

function caseIdentity(taskDir: string, dir: string): string | null {
  const invocation = readOptionalJson(path.join(taskDir, dir, 'recipe-invocation.json'));
  if (!isRecord(invocation) || typeof invocation.recipeDigest !== 'string') return null;
  return `${invocation.recipeDigest}\n${JSON.stringify(invocation.params ?? {})}`;
}

/** A criterion row still carries its registered text; other claim ids always do. */
function registeredText(
  registered: readonly AcceptanceCriterionRef[],
  row: { id: string; text: string },
): boolean {
  if (!ACCEPTANCE_CRITERION_ID_PATTERN.test(row.id)) return true;
  return registered.find(({ id }) => id === row.id)?.text === row.text;
}

/** The rows a repair kept from originals beside its package, as its engine selection names them. */
function retainedRows(root: string): Map<string, RecipeClaimEvidence> {
  const selection = readOptionalJson(path.join(root, 'repair-selection.json'));
  const rows = new Map<string, RecipeClaimEvidence>();
  if (!isRecord(selection) || !Array.isArray(selection.claims)) return rows;
  for (const { claimId, source, recipeRunId } of selection.claims.filter(isRecord)) {
    if (source !== 'retained') continue;
    const original = `comparison-dependencies/${recipeRunId}`;
    const claims = readOptionalJson(path.join(root, original, 'acceptance-status.json'));
    const row = isRecipeClaimLedger(claims)
      ? claims.criteria.find(({ id }) => id === claimId)
      : undefined;
    if (row)
      rows.set(row.id, {
        ...row,
        evidence: row.evidence.map((file) => `${original}/${file}`),
        retainedFrom: String(recipeRunId),
      });
  }
  return rows;
}

/** One retained case rebuilt from its engine package, as the transfer wrote it. */
function readCase(
  taskDir: string,
  dir: string,
  registered: readonly AcceptanceCriterionRef[],
): CaseExecution | null {
  const realTask = fs.realpathSync(taskDir);
  const root = path.join(taskDir, dir);
  const claims = readOptionalJson(path.join(root, 'acceptance-status.json'));
  if (!isRecipeClaimLedger(claims) || !fs.existsSync(path.join(root, 'trace.json'))) return null;
  const trace = `${dir}/trace.json`;
  const rows = new Map<string, QaClaimRow>();
  const retained = retainedRows(root);
  for (const fresh of claims.criteria) {
    const row = retained.get(fresh.id) ?? fresh;
    if (!registeredText(registered, row)) continue;
    const evidence = row.evidence
      .map((file) => taskRelativePath(realTask, path.resolve(root, file)))
      .filter((file): file is string => file !== null);
    rows.set(row.id, {
      ...row,
      evidence: [...new Set([trace, ...evidence])],
      recipeRunId: claims.recipeRunId,
    });
  }
  return { dir, recipeRunId: claims.recipeRunId, identity: caseIdentity(taskDir, dir), rows };
}

/**
 * Every case the stored ledger still binds: each row names its contributing case
 * traces. A case whose package is gone or now holds another execution is dropped.
 * `own` maps a criterion to its stored row, kept on the case it came from.
 */
function storedCases(
  taskDir: string,
  registered: readonly AcceptanceCriterionRef[],
  stored: RecipeClaimLedger,
): { cases: CaseExecution[]; own: Map<string, QaClaimRow> } {
  const cases = new Map<string, CaseExecution>();
  const own = new Map<string, QaClaimRow>();
  for (const row of stored.criteria as readonly QaClaimRow[]) {
    if (!registeredText(registered, row)) continue;
    for (const dir of row.evidence.flatMap((file) => traceDir(file) ?? [])) {
      if (cases.has(dir)) continue;
      const entry = readCase(taskDir, dir, registered);
      if (entry) cases.set(dir, entry);
    }
    // The stored row keeps transfer-time detail (a repair's retained rows) on its own
    // case while all of its own evidence is still present.
    const execution = acceptanceRowExecution(stored, row);
    const source = [...cases.values()].find((entry) => entry.recipeRunId === execution);
    if (!source) continue;
    const evidence = row.evidence.filter((file) => [null, source.dir].includes(traceDir(file)));
    if (!evidence.every((file) => fs.existsSync(path.join(taskDir, file)))) continue;
    // The engine note and class, never a previous aggregate's.
    const engine = source.rows.get(row.id);
    const kept: QaClaimRow = {
      ...row,
      evidence,
      recipeRunId: execution,
      note: engine?.note,
      evidenceClass: engine?.evidenceClass,
    };
    source.rows.set(row.id, kept);
    own.set(row.id, kept);
  }
  return { cases: [...cases.values()], own };
}

/** The new execution's own case, keyed by the package its trace sits in. */
function newCase(taskDir: string, claims: RecipeClaimLedger): CaseExecution {
  const dir =
    claims.criteria.flatMap((row) => row.evidence.flatMap((file) => traceDir(file) ?? []))[0] ?? '';
  return {
    dir,
    recipeRunId: claims.recipeRunId,
    identity: dir ? caseIdentity(taskDir, dir) : null,
    rows: new Map(
      claims.criteria.map((row) => [row.id, { ...row, recipeRunId: claims.recipeRunId }]),
    ),
  };
}

function caseRun(taskDir: string, entry: CaseExecution) {
  if (entry.run) return entry.run;
  const trace = readOptionalJson(path.join(taskDir, entry.dir, 'trace.json'));
  // A trace without runner metadata is written as a bare entry array.
  const entries = Array.isArray(trace)
    ? trace
    : isRecord(trace) && Array.isArray(trace.entries)
      ? trace.entries
      : [];
  const summary = readOptionalJson(path.join(taskDir, entry.dir, 'summary.json'));
  const counts = isRecord(summary) && isRecord(summary.cause_counts) ? summary.cause_counts : {};
  const infraError = [...INFRA_CAUSES].some((cause) => Number(counts[cause] ?? 0) > 0);
  entry.run = { entries, infraError };
  return entry.run;
}

/** The failed proving assertions of a row: their node and blamed cause. */
function failedAssertions(
  taskDir: string,
  entry: CaseExecution,
  row: QaClaimRow,
): Array<{ nodeId: string; cause: string }> {
  const { entries } = caseRun(taskDir, entry);
  return row.assertionIndices.flatMap((index) => {
    const step: unknown = entries[index];
    if (!isRecord(step) || step.ok !== false) return [];
    return [
      {
        nodeId: typeof step.nodeId === 'string' ? step.nodeId : `#${index}`,
        cause: typeof step.cause_class === 'string' ? step.cause_class : 'unknown',
      },
    ];
  });
}

/**
 * Product failure: a proving assertion failed on the subject (or an unclassified cause).
 * Infrastructure error: every failed proving assertion blamed the harness or environment.
 */
function caseOutcome(taskDir: string, entry: CaseExecution, row: QaClaimRow): CaseOutcome {
  if (row.verdict === 'proven') return 'proven';
  if (row.verdict === 'failed') {
    const failed = failedAssertions(taskDir, entry, row);
    return failed.length > 0 && failed.every(({ cause }) => INFRA_CAUSES.has(cause))
      ? 'infra-error'
      : 'product-failure';
  }
  // A required proof that never executed in a run the harness or environment broke.
  return row.verdict === 'missing' && caseRun(taskDir, entry).infraError
    ? 'infra-error'
    : 'incomplete';
}

/** One criterion row over every case that addresses it; the worst outcome stands. */
function aggregateRow(
  taskDir: string,
  id: string,
  cases: readonly CaseExecution[],
  storedRow: QaClaimRow | undefined,
): QaClaimRow | undefined {
  const addressed = cases.flatMap((entry) => {
    const row = entry.rows.get(id);
    return row && row.recipeNodes.length > 0
      ? [{ entry, row, outcome: caseOutcome(taskDir, entry, row) }]
      : [];
  });
  if (addressed.length === 0) {
    // No case proves it: the stored row stands while its case does, else the newest row.
    const alive = storedRow && cases.some((entry) => entry.rows.get(id) === storedRow);
    return alive ? storedRow : (cases.at(-1)?.rows.get(id) ?? storedRow);
  }
  // A failed verdict outranks any other of the same outcome; remaining ties go to the newest case.
  const severity = ({ outcome, row }: (typeof addressed)[number]) =>
    RANK[outcome] * 2 + (row.verdict === 'failed' ? 1 : 0);
  const worst = addressed.reduce((best, next) => (severity(next) >= severity(best) ? next : best));
  const evidence = [
    ...new Set([
      ...worst.row.evidence,
      ...addressed.filter((item) => item !== worst).map(({ entry }) => `${entry.dir}/trace.json`),
    ]),
  ];
  // Every case counts, so a test-only case is never shown with another case's class. A case
  // recorded before evidence classes could be anything, so the criterion then never reads as
  // observed behavior.
  const classes = addressed.map(({ row }) => row.evidenceClass);
  const weakest = weakestEvidenceClass(classes);
  const evidenceClass =
    weakest === 'observed_behavior' && classes.includes(undefined) ? undefined : weakest;
  if (worst.outcome === 'proven') return { ...worst.row, evidence, evidenceClass };
  const label = ({ outcome, row }: (typeof addressed)[number]) =>
    row.verdict === 'awaiting-review' && outcome === 'incomplete'
      ? 'awaiting review'
      : LABEL[outcome];
  // Name the failed assertions, so a case that proved part of a criterion reads as such.
  const describe = (item: (typeof addressed)[number]) => {
    const failed =
      item.row.verdict === 'failed' ? failedAssertions(taskDir, item.entry, item.row) : [];
    const nodes = failed.map(({ nodeId }) => nodeId).join(', ');
    return `${label(item)} in ${item.entry.dir}${nodes ? ` (failed: ${nodes})` : ''}`;
  };
  const outcomes = addressed.map(describe);
  const note = [
    ...(worst.row.note ? [worst.row.note] : []),
    `${describe(worst)}.`,
    ...(outcomes.length > 1 ? [`Cases: ${outcomes.join('; ')}.`] : []),
  ].join(' ');
  return { ...worst.row, evidence, evidenceClass, note };
}

/**
 * One QA ledger keyed by claim id over every retained case execution. A later
 * execution of the same recipe and parameters, or a rerun into the same package
 * directory, supersedes the earlier attempt; every other case stays bound.
 */
export function aggregateCaseClaims(
  taskDir: string,
  registered: readonly AcceptanceCriterionRef[],
  claims: RecipeClaimLedger,
  stored: unknown,
): RecipeClaimLedger {
  const current = newCase(taskDir, claims);
  const valid = isRecipeClaimLedger(stored) && validateAcceptanceStatusLedger(stored).length === 0;
  const prior = valid
    ? storedCases(taskDir, registered, stored)
    : { cases: [], own: new Map<string, QaClaimRow>() };
  const cases = [
    ...prior.cases.filter(
      (entry) =>
        entry.dir !== current.dir &&
        entry.recipeRunId !== current.recipeRunId &&
        (entry.identity === null || entry.identity !== current.identity),
    ),
    current,
  ];
  const ids = [...new Set([...claims.criteria.map(({ id }) => id), ...prior.own.keys()])];
  const criteria = ids.flatMap((id) => aggregateRow(taskDir, id, cases, prior.own.get(id)) ?? []);
  return { ...claims, criteria };
}
