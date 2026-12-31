// Checks that failed in an earlier attempt of a task's recipe and that this attempt no longer
// makes: the node was removed, its expectation changed, or the passing path skips it. A finding is
// a prompt for review, not a verdict: correcting a wrong check looks the same from here.
import fs from 'node:fs';
import path from 'node:path';

import {
  canonicalRecipeJson,
  isRecord,
  normalizeRecipeClaimId,
  RECIPE_ASSERTION_ACTIONS,
  type RecipeResolutionDocument,
  resolvedRecipeArtifactPath,
} from '@farmslot/protocol';
import { collectProofNodes } from '@farmslot/recipe-runner';
import { proofDocument } from '@farmslot/recipe-runner/evidence';

type CheckNode = Record<string, unknown> & { action: string };

export interface CheckAttempt {
  id: string;
  status: string;
  startedAt: string;
  recipe: unknown;
  /** The attempt's parameters, as its invocation recorded them. */
  params: Record<string, unknown>;
  /** Every node of the recipe and of the recipes it calls, by its trace id. */
  nodes: ReadonlyMap<string, CheckNode>;
  trace: readonly Record<string, unknown>[];
}

export interface WeakenedCheck {
  nodeId: string;
  action: string;
  change: 'removed' | 'changed' | 'skipped';
  /** What differs, for a changed check. */
  fields?: string[];
  /** The earlier attempt it failed in. */
  failedRun: string;
}

/** The folder a task's `run` attempts share; anywhere else, neighbours are unrelated runs. */
const ATTEMPTS_FOLDER = 'recipe-runs';
/** The check failed to run, which says nothing about its expectation. */
const NOT_THE_CHECK = new Set(['environment', 'harness']);
/** What a node says about itself, where it leads and how long it tries; not what it expects. */
const NOT_EXPECTATION =
  /^(?:intent|title|label|description|proves|next|default|cases|source|node|captureClaimBindings|retry.*|timeout.*|poll.*|interval.*)$/u;
const NEVER_A_CHECK = new Set(['call', 'end', 'index_artifacts']);

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : [];
const nodeIdOf = (entry: Record<string, unknown>) => String(entry.nodeId ?? entry.id ?? '');
const provenClaims = (node: CheckNode) => strings(node.proves).map(normalizeRecipeClaimId);

/** The parameters a value names, with what the recipe's caller gave them. */
function usedParams(
  value: unknown,
  prefix: string,
  attempt: CheckAttempt,
): Record<string, unknown> {
  const used: Record<string, unknown> = {};
  const caller = attempt.nodes.get(prefix.slice(0, -1));
  const given = caller ? (isRecord(caller.params) ? caller.params : {}) : attempt.params;
  for (const [, name] of JSON.stringify(value).matchAll(/\{\{\s*params\.([\w-]+)/gu)) {
    used[`params.${name}`] = given[name!];
    if (caller)
      Object.assign(used, usedParams([given[name!]], parentPrefix(prefix.slice(0, -1)), attempt));
  }
  return used;
}

const parentPrefix = (id: string) => id.slice(0, id.lastIndexOf('/') + 1);

/** What a check expects, and of what: the node it reads counts by content, not by name. */
function expectation(
  id: string,
  node: CheckNode,
  attempt: CheckAttempt,
  seen: ReadonlySet<string> = new Set(),
): Record<string, unknown> {
  const prefix = parentPrefix(id);
  const own = Object.fromEntries(
    Object.entries(node).filter(([key]) => !NOT_EXPECTATION.test(key)),
  );
  const sourceId = node.source ?? node.node;
  const source =
    typeof sourceId === 'string' && !seen.has(id)
      ? attempt.nodes.get(prefix + sourceId)
      : undefined;
  return {
    ...own,
    ...usedParams(own, prefix, attempt),
    ...(source
      ? { source: expectation(prefix + String(sourceId), source, attempt, new Set(seen).add(id)) }
      : sourceId === undefined
        ? {}
        : { source: sourceId }),
  };
}

function changedFields(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((key) => canonicalRecipeJson(before[key]) !== canonicalRecipeJson(after[key]))
    .sort();
}

function claimsOf(attempt: CheckAttempt): Set<string> {
  const targets =
    isRecord(attempt.recipe) && Array.isArray(attempt.recipe.proofTargets)
      ? attempt.recipe.proofTargets.flatMap((target) =>
          isRecord(target) && typeof target.id === 'string' ? [target.id] : [],
        )
      : [];
  return new Set([
    ...targets.map(normalizeRecipeClaimId),
    ...[...attempt.nodes.values()].flatMap(provenClaims),
  ]);
}

/** A task can hold several recipes: only versions of one, or recipes for one claim, compare. */
function sameSubject(left: CheckAttempt, right: CheckAttempt): boolean {
  const name = ({ recipe }: CheckAttempt) =>
    isRecord(recipe) ? (recipe.title ?? recipe.description) : undefined;
  if (name(left) !== undefined && name(left) === name(right)) return true;
  const claims = claimsOf(right);
  return [...claimsOf(left)].some((claim) => claims.has(claim));
}

/** The checks whose last execution in this attempt failed on what they observed. */
function failedChecks(attempt: CheckAttempt): [string, CheckNode][] {
  const last = new Map(attempt.trace.map((entry) => [nodeIdOf(entry), entry]));
  return [...last].flatMap(([id, entry]): [string, CheckNode][] => {
    const node = attempt.nodes.get(id);
    if (!node || entry.ok !== false || NOT_THE_CHECK.has(String(entry.cause_class))) return [];
    const isCheck =
      RECIPE_ASSERTION_ACTIONS.has(node.action) ||
      node.action === 'assert_exit_code' ||
      entry.runsTests === true ||
      provenClaims(node).length > 0;
    return isCheck && !NEVER_A_CHECK.has(node.action) ? [[id, node]] : [];
  });
}

/** Compare `current` with the attempts before it. One finding per node, from its first failure. */
export function findWeakenedChecks(
  current: CheckAttempt,
  earlier: readonly CheckAttempt[],
): WeakenedCheck[] {
  const attempts = earlier
    .filter((attempt) => attempt.startedAt < current.startedAt && sameSubject(attempt, current))
    .sort((left, right) => (left.startedAt < right.startedAt ? -1 : 1));
  const found = new Map<string, WeakenedCheck>();
  attempts.forEach((attempt, index) => {
    for (const [nodeId, node] of failedChecks(attempt)) {
      if (found.has(nodeId)) continue;
      const expected = expectation(nodeId, node, attempt);
      const claims = provenClaims(node);
      /** The nodes of another attempt that expect the same, under any name, for the same claims. */
      const same = (other: CheckAttempt) =>
        [...other.nodes].filter(
          ([id, candidate]) =>
            candidate.action === node.action &&
            claims.every((claim) => provenClaims(candidate).includes(claim)) &&
            changedFields(expected, expectation(id, candidate, other)).length === 0,
        );
      const passed = (other: CheckAttempt) => {
        const ids = new Set(same(other).map(([id]) => id));
        return other.trace.some((entry) => entry.ok === true && ids.has(nodeIdOf(entry)));
      };
      if ([...attempts.slice(index + 1), current].some(passed)) continue;
      const base = { nodeId, action: node.action, failedRun: attempt.id };
      if (same(current).length > 0) {
        // Still there: a run that failed first may not have reached it, a passing one avoided it.
        if (current.status === 'pass') found.set(nodeId, { ...base, change: 'skipped' });
        continue;
      }
      const edited = current.nodes.get(nodeId);
      if (!edited || edited.action !== node.action) {
        found.set(nodeId, { ...base, change: 'removed' });
        continue;
      }
      const fields = changedFields(expected, expectation(nodeId, edited, current));
      if (!claims.every((claim) => provenClaims(edited).includes(claim))) fields.push('proves');
      found.set(nodeId, { ...base, change: 'changed', fields });
    }
  });
  return [...found.values()];
}

export function describeWeakenedCheck(check: WeakenedCheck): string {
  const what = {
    removed: 'was removed',
    changed: `was changed (${(check.fields ?? []).join(', ')})`,
    skipped: 'did not run',
  }[check.change];
  return `Check ${check.nodeId} (${check.action}) failed in run ${check.failedRun} and ${what} in this run. Confirm that the claim is still proven.`;
}

const readJson = (dir: string, file: string): unknown =>
  JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));

/** A run still in progress, or stopped before its package was written, has no summary to read. */
function readSummary(dir: string): Record<string, unknown> | undefined {
  if (!fs.existsSync(path.join(dir, 'summary.json'))) return undefined;
  const summary = readJson(dir, 'summary.json');
  return isRecord(summary) ? summary : undefined;
}

function traceEntries(trace: unknown): Record<string, unknown>[] {
  const entries = isRecord(trace) ? trace.entries : trace;
  return Array.isArray(entries) ? entries.filter(isRecord) : [];
}

/** Undefined for a gateway-authorised repair, which re-proves chosen claims by design. */
function readAttempt(
  dir: string,
  summary: Readonly<Record<string, unknown>>,
  trace?: readonly unknown[],
): CheckAttempt | undefined {
  const invocation = readJson(dir, 'recipe-invocation.json');
  if (isRecord(invocation) && invocation.repair !== undefined) return undefined;
  const recipe = readJson(dir, 'recipe.json');
  const { dependencies } = readJson(dir, 'recipe-resolution.json') as RecipeResolutionDocument;
  const documents = new Map(
    dependencies.map(({ ref, digest }) => [
      ref,
      proofDocument(readJson(dir, resolvedRecipeArtifactPath(digest) ?? digest)),
    ]),
  );
  return {
    id: path.basename(dir),
    status: String(summary.status),
    startedAt: String(summary.startedAt),
    recipe,
    params: isRecord(invocation) && isRecord(invocation.params) ? invocation.params : {},
    nodes: collectProofNodes(proofDocument(recipe), documents) as ReadonlyMap<string, CheckNode>,
    trace: traceEntries(trace ?? readJson(dir, 'trace.json')),
  };
}

export interface WeakenedCheckReview {
  checks: WeakenedCheck[];
  /** Earlier attempts that could not be compared, each with its reason. */
  unread: string[];
}

/**
 * Review one attempt against the earlier attempts of its task. `live` is the summary and trace of
 * a run that is still writing its package.
 */
export function reviewWeakenedChecks(
  artifactDir: string,
  live?: { summary: Readonly<Record<string, unknown>>; trace: readonly unknown[] },
): WeakenedCheckReview {
  const dir = path.resolve(artifactDir);
  const root = path.dirname(dir);
  const none: WeakenedCheckReview = { checks: [], unread: [] };
  if (path.basename(root) !== ATTEMPTS_FOLDER) return none;
  const summary = live?.summary ?? readSummary(dir);
  // A partial run stops before the checks it leaves out.
  if (!summary || summary.stopAfterNode !== undefined) return none;
  const unread: string[] = [];
  const attempt = <T>(id: string, read: () => T): T | undefined => {
    try {
      return read();
    } catch (error) {
      // An older or damaged package must not stop this run; the reader learns it was not compared.
      // The message can quote a local path or the file, and these lines reach a PR body.
      const { code, name } = error as NodeJS.ErrnoException;
      unread.push(`${id}: its package could not be read (${code ?? name})`);
      return undefined;
    }
  };
  const summaries = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== path.basename(dir))
    .flatMap(({ name }) => {
      const earlier = attempt(name, () => readSummary(path.join(root, name)));
      return earlier && String(earlier.startedAt) < String(summary.startedAt)
        ? [{ name, summary: earlier }]
        : [];
    });
  if (!summaries.some((entry) => entry.summary.status !== 'pass')) return { checks: [], unread };
  const current = attempt(path.basename(dir), () => readAttempt(dir, summary, live?.trace));
  if (!current) return { checks: [], unread };
  const earlier = summaries.flatMap(
    ({ name, summary: own }) => attempt(name, () => readAttempt(path.join(root, name), own)) ?? [],
  );
  return { checks: findWeakenedChecks(current, earlier), unread };
}

/** The review as lines for a report, a warning list or a PR body. */
export function weakenedCheckLines({ checks, unread }: WeakenedCheckReview): string[] {
  return [
    ...checks.map(describeWeakenedCheck),
    ...unread.map((reason) => `Not compared with run ${reason}`),
  ];
}

/** Advisory for a finished package: a corrected check and an evaded one look the same from here. */
export function weakenedCheckWarnings(artifactDir: string): string[] {
  return weakenedCheckLines(reviewWeakenedChecks(artifactDir));
}
