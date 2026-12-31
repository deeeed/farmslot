// Checks that failed in an earlier attempt of a task's recipe and that this attempt no longer
// makes: the node was removed, its expectation changed, or the passing path skips it. A finding is
// a prompt for review, not a verdict: correcting a wrong check looks the same from here.
import { readdir } from 'node:fs/promises';
import path from 'node:path';

import {
  canonicalRecipeJson,
  isRecord,
  normalizeRecipeClaimId,
  normalizeRecipeRef,
  RECIPE_ASSERTION_ACTIONS,
} from '@farmslot/protocol';
import { isTestCommand } from '@farmslot/recipe-runner/evidence';

import {
  AttemptChecks,
  type AttemptDocuments,
  type CheckAttempt,
  checkAttempt,
  type CheckNode,
  readAttemptDocuments,
  readAttemptSummary,
} from './check-attempt.js';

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
const NEVER_A_CHECK = new Set(['call', 'end', 'index_artifacts']);
const CHANGES: ReadonlySet<unknown> = new Set(['removed', 'changed', 'skipped']);

function changedFields(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((key) => canonicalRecipeJson(before[key]) !== canonicalRecipeJson(after[key]))
    .sort();
}

/** The claims a recipe declares, and those of the recipes it calls that it does not bind. */
function claimTargets({ recipe, nodes }: CheckAttempt): string[] {
  const targets = isRecord(recipe) && Array.isArray(recipe.proofTargets) ? recipe.proofTargets : [];
  const own = targets.flatMap((target) =>
    isRecord(target) && typeof target.id === 'string' ? [normalizeRecipeClaimId(target.id)] : [],
  );
  const called = [...nodes].flatMap(([id, { proves }]) => {
    // Unrelated recipes can name a claim alike, so the recipe that declares it counts too.
    const ref = nodes.get(id.slice(0, Math.max(0, id.lastIndexOf('/'))))?.ref;
    return Array.isArray(proves) && typeof ref === 'string'
      ? proves
          .filter((claim) => String(claim).includes('/'))
          .map((claim) => `${normalizeRecipeRef(ref)} ${claim}`)
      : [];
  });
  return [...own, ...called];
}

/** A task can hold several recipes: only versions of one, or recipes for one claim, compare. */
function sameSubject(left: CheckAttempt, right: CheckAttempt): boolean {
  const name = ({ recipe }: CheckAttempt) =>
    isRecord(recipe) ? (recipe.title ?? recipe.description) : undefined;
  if (name(left) !== undefined && name(left) === name(right)) return true;
  const claims = new Set(claimTargets(right));
  return claimTargets(left).some((claim) => claims.has(claim));
}

/** The run records this from the resolved command; an older trace leaves the authored one. */
const runsTests = (entry: Record<string, unknown>, node: CheckNode) =>
  entry.runsTests ??
  (node.action === 'command' && isTestCommand(String(node.cmd ?? node.command ?? '')));

/** The checks whose last execution in this attempt failed on what they observed. */
function failedChecks(checks: AttemptChecks): [string, CheckNode][] {
  return [...checks.executions()].flatMap(([id, entry]): [string, CheckNode][] => {
    const node = checks.attempt.nodes.get(id);
    if (!node || entry.ok !== false || NOT_THE_CHECK.has(String(entry.cause_class))) return [];
    const isCheck =
      RECIPE_ASSERTION_ACTIONS.has(node.action) ||
      node.action === 'assert_exit_code' ||
      runsTests(entry, node) === true ||
      checks.claims(id).length > 0;
    return isCheck && !NEVER_A_CHECK.has(node.action) ? [[id, node]] : [];
  });
}

/**
 * The node of `after` that makes the check `id` of `before`, under any name. Checks that expect the
 * same pair one to one, first by name and then in order, so the one that was there already cannot
 * stand in for the one that was edited.
 */
function counterpart(id: string, before: AttemptChecks, after: AttemptChecks): string | undefined {
  const content = canonicalRecipeJson(before.expected(id));
  const keepsClaims = (from: string, to: string) => {
    const claims = after.claims(to);
    return before.claims(from).every((claim) => claims.includes(claim));
  };
  const candidates = after.withContent(content);
  const keepsName = (name: string) => candidates.includes(name) && keepsClaims(name, name);
  if (keepsName(id)) return id;
  if (candidates.length === 0) return undefined;
  const twins = before.withContent(content);
  const named = new Set(twins.filter(keepsName));
  const free = candidates
    .filter((name) => !named.has(name))
    .sort((left, right) => after.claims(left).length - after.claims(right).length);
  const unpaired = twins
    .filter((name) => !named.has(name))
    .sort((left, right) => before.claims(right).length - before.claims(left).length);
  for (const twin of unpaired) {
    const at = free.findIndex((name) => keepsClaims(twin, name));
    const [match] = at < 0 ? [] : free.splice(at, 1);
    if (twin === id) return match;
  }
  return undefined;
}

/** Compare `current` with the attempts before it. One finding per node, from its first failure. */
export function findWeakenedChecks(
  current: CheckAttempt,
  earlier: readonly CheckAttempt[],
): WeakenedCheck[] {
  const attempts = earlier
    .filter((attempt) => attempt.startedAt < current.startedAt && sameSubject(attempt, current))
    .sort((left, right) => (left.startedAt < right.startedAt ? -1 : 1))
    .map((attempt) => new AttemptChecks(attempt));
  const now = new AttemptChecks(current);
  const found = new Map<string, WeakenedCheck>();
  attempts.forEach((attempt, index) => {
    const passedIn = (nodeId: string, later: AttemptChecks) => {
      const match = counterpart(nodeId, attempt, later);
      return match !== undefined && later.executions().get(match)?.ok === true;
    };
    for (const [nodeId, node] of failedChecks(attempt)) {
      if (found.has(nodeId)) continue;
      if (passedIn(nodeId, now)) continue;
      if (attempts.slice(index + 1).some((later) => passedIn(nodeId, later))) continue;
      const base = { nodeId, action: node.action, failedRun: attempt.attempt.id };
      if (counterpart(nodeId, attempt, now) !== undefined) {
        // Still there: a run that failed first may not have reached it, a passing one avoided it.
        if (current.status === 'pass') found.set(nodeId, { ...base, change: 'skipped' });
        continue;
      }
      if (current.nodes.get(nodeId)?.action !== node.action) {
        found.set(nodeId, { ...base, change: 'removed' });
        continue;
      }
      const fields = changedFields(attempt.expected(nodeId), now.expected(nodeId));
      const claims = now.claims(nodeId);
      if (!attempt.claims(nodeId).every((claim) => claims.includes(claim))) fields.push('proves');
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

/** The findings a run recorded. They outlive the attempts they were found in. */
function recordedChecks(summary: Readonly<Record<string, unknown>>): WeakenedCheck[] {
  const recorded = Array.isArray(summary.weakenedChecks) ? summary.weakenedChecks : [];
  return recorded.filter(
    (check): check is WeakenedCheck =>
      isRecord(check) &&
      [check.nodeId, check.action, check.failedRun].every((text) => typeof text === 'string') &&
      CHANGES.has(check.change) &&
      (check.fields === undefined || Array.isArray(check.fields)),
  );
}

export interface WeakenedCheckReview {
  checks: WeakenedCheck[];
  /** Earlier attempts that could not be compared, each with its reason. */
  unread: string[];
}

/**
 * Review one attempt against the earlier attempts of its task. `known` is what the caller has
 * already: a loaded package, or the summary and trace of a run still writing its own.
 */
export async function reviewWeakenedChecks(
  artifactDir: string,
  known?: AttemptDocuments,
): Promise<WeakenedCheckReview> {
  const dir = path.resolve(artifactDir);
  const root = path.dirname(dir);
  const summary = known ? known.summary : await readAttemptSummary(dir);
  if (!isRecord(summary)) return { checks: [], unread: [] };
  const checks = recordedChecks(summary);
  const unread: string[] = [];
  // A partial run stops before the checks it leaves out.
  if (path.basename(root) !== ATTEMPTS_FOLDER || summary.stopAfterNode !== undefined)
    return { checks, unread };
  const attempt = async <T>(id: string, read: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await read();
    } catch (error) {
      // An older or damaged package must not stop this run; the reader learns it was not compared.
      // The message can quote a local path or the file, and these lines reach a PR body.
      const { code, name } = error as NodeJS.ErrnoException;
      unread.push(`${id}: its package could not be read (${code ?? name})`);
      return undefined;
    }
  };
  const summaries: { name: string; summary: Record<string, unknown> }[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === path.basename(dir)) continue;
    const { name } = entry;
    const earlier = await attempt(name, () => readAttemptSummary(path.join(root, name)));
    if (earlier && String(earlier.startedAt) < String(summary.startedAt))
      summaries.push({ name, summary: earlier });
  }
  if (!summaries.some((entry) => entry.summary.status !== 'pass')) return { checks, unread };
  const current = await attempt(path.basename(dir), async () =>
    checkAttempt(
      path.basename(dir),
      known?.resolvedRecipes
        ? known
        : await readAttemptDocuments(dir, { summary, trace: known?.trace }),
    ),
  );
  if (!current) return { checks, unread };
  const earlier: CheckAttempt[] = [];
  for (const { name, summary: own } of summaries) {
    const read = await attempt(name, async () =>
      checkAttempt(name, await readAttemptDocuments(path.join(root, name), { summary: own })),
    );
    if (read) earlier.push(read);
  }
  const recorded = new Set(checks.map(({ nodeId }) => nodeId));
  const compared = findWeakenedChecks(current, earlier);
  return {
    checks: [...checks, ...compared.filter((check) => !recorded.has(check.nodeId))],
    unread,
  };
}

/**
 * The review as lines for a report, a warning list or a PR body. Advisory: a corrected check and an
 * evaded one look the same from here.
 */
export function weakenedCheckLines({ checks, unread }: WeakenedCheckReview): string[] {
  return [
    ...checks.map(describeWeakenedCheck),
    ...unread.map((reason) => `Not compared with run ${reason}`),
  ];
}
