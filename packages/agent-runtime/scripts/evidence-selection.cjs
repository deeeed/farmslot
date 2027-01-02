'use strict';
// Which recipe run a task's proof stands on: the selected attempt, plus any run an affirmative
// no-rerun decision names. Completion checks the evidence manifest against it, and the rerun step
// of a checklist is refused while newer source has neither a rerun nor a decision.

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { normalizeArtifactPath } = require('./evidence-manifest.cjs');
const {
  NO_RERUN_DECISION_PATHS,
  RECIPE_DECISION_PATH,
  recordsNoRerunDecision,
} = require('./no-rerun-decision.cjs');

const RECIPE_RUN = /\brecipe-runs\/[A-Za-z0-9][A-Za-z0-9._-]*/g;
const RERUN_STEP = /\brerun proof or record no-rerun\b/i;

/** The selected attempt's path below `artifacts/`, or null. */
function selectedRoot(taskDir) {
  // Recipe-free tasks load nothing: the selection helper needs the built protocol package.
  if (!fs.existsSync(path.join(taskDir, 'artifacts', 'latest-valid-recipe-run.json'))) return null;
  const { readRecipeAttemptSelection } = require('./retained-recipe-attempt.cjs');
  return readRecipeAttemptSelection(taskDir)?.relativeArtifactRoot ?? null;
}

/** The affirmative no-rerun decisions of a task, with when each was last written. */
function noRerunDecisions(taskDir) {
  return [...NO_RERUN_DECISION_PATHS, RECIPE_DECISION_PATH].flatMap((relPath) => {
    const file = path.join(taskDir, relPath);
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) return [];
    const text = fs.readFileSync(file, 'utf8');
    return recordsNoRerunDecision(relPath, text) ? [{ relPath, text, mtimeMs: stat.mtimeMs }] : [];
  });
}

/**
 * Manifest entries that show another recipe run than the selected one: a rerun moved the
 * selection and the manifest kept the earlier run's capture. Evidence outside `recipe-runs/` (a
 * frame cut from the video, a manual capture) names no run, so nothing says it is stale; a
 * `before` comes from a baseline run by design.
 */
function otherRunEvidence(taskDir, manifest, artifactRoot) {
  const selectedRun = selectedRoot(taskDir)?.match(RECIPE_RUN)?.[0];
  if (!selectedRun) return [];
  const named = new Set([selectedRun]);
  for (const { text } of noRerunDecisions(taskDir))
    for (const run of text.match(RECIPE_RUN) ?? []) named.add(run.replace(/\.+$/, ''));
  const entries = [
    ...(manifest.before_after_pairs ?? []).map((pair, index) => [
      `before_after_pairs[${index}].after`,
      pair.after,
    ]),
    ...(manifest.standalone ?? []).map((entry, index) => [`standalone[${index}].file`, entry.file]),
    ['videos.after', manifest.videos?.after],
  ];
  return entries.flatMap(([field, value]) => {
    const relative = normalizeArtifactPath(value);
    const file = relative && path.posix.join(artifactRoot, relative.slice('artifacts/'.length));
    const run = file?.match(/^artifacts\/(recipe-runs\/[^/]+)\//)?.[1];
    if (!run || named.has(run)) return [];
    return [
      `evidence-manifest.json ${field} points at ${file}, outside the selected run ${selectedRun}; ` +
        `use the capture of the selected run, or name ${run} in the reason of artifacts/no-rerun.md`,
    ];
  });
}

function git(cwd, args) {
  const result = spawnSync('git', ['--no-optional-locks', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  });
  return result.status === 0 ? result.stdout : null;
}

/** The newest edit among files that differ from `commit` or are untracked, outside the task. */
function newestSourceEdit(checkout, commit, taskDir) {
  const changed = git(checkout, ['diff', '--name-only', '-z', commit, '--']);
  const untracked = git(checkout, ['ls-files', '-z', '--others', '--exclude-standard']);
  if (changed === null || untracked === null) return undefined;
  const task = fs.realpathSync(taskDir);
  let newest = null;
  for (const name of `${changed}${untracked}`.split('\0').filter(Boolean)) {
    const file = path.join(checkout, name);
    if (file.startsWith(task + path.sep) || name.startsWith('.node-link-staging/')) continue;
    const mtimeMs = fs.lstatSync(file, { throwIfNoEntry: false })?.mtimeMs;
    if (mtimeMs !== undefined && mtimeMs > (newest?.mtimeMs ?? 0)) newest = { name, mtimeMs };
  }
  return newest;
}

/** What the source did since the selected run started, or null when its proof still covers it. */
function sourceSinceSelectedRun(taskDir) {
  const root = selectedRoot(taskDir);
  if (!root) return null;
  const attempt = path.join(taskDir, 'artifacts', root);
  const summaryFile = path.join(attempt, 'summary.json');
  if (!fs.existsSync(summaryFile)) return null;
  const summary = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));
  const startedAtMs = Date.parse(summary.startedAt ?? '');
  // An attempt from before the runner recorded its checkout says nothing about the source.
  if (!/^[a-f0-9]{40,64}$/i.test(summary.sourceCommit ?? '') || Number.isNaN(startedAtMs))
    return null;
  const observed =
    typeof summary.sourceRoot === 'string' ? path.resolve(attempt, summary.sourceRoot) : taskDir;
  if (!fs.existsSync(observed)) return null;
  const checkout = git(observed, ['rev-parse', '--show-toplevel'])?.trim();
  const head = git(observed, ['rev-parse', 'HEAD'])?.trim();
  if (!checkout || !head) return null;
  const edit = newestSourceEdit(fs.realpathSync(checkout), summary.sourceCommit, taskDir);
  const edited = edit && edit.mtimeMs >= startedAtMs ? edit : null;
  const moved = head !== summary.sourceCommit.toLowerCase();
  if (!edited && !moved) return null;
  return {
    editedAtMs: edited?.mtimeMs ?? null,
    reason: edited
      ? `${edited.name} changed ${new Date(edited.mtimeMs).toISOString()}, after the selected run ${root} started ${summary.startedAt}`
      : `HEAD is ${head.slice(0, 12)}, but the selected run ${root} recorded ${summary.sourceCommit.slice(0, 12)}`,
  };
}

/**
 * Why the rerun step cannot be ticked yet, or null: the source moved past the selected run and
 * no decision written since then says why its proof still holds.
 */
function rerunRefusal(taskDir, item) {
  if (!RERUN_STEP.test(item.rawLabel)) return null;
  let since;
  try {
    since = sourceSinceSelectedRun(taskDir);
  } catch (error) {
    return `step ${item.stepNumber}: the selected recipe run cannot be read (${error.message})`;
  }
  if (!since) return null;
  const decisions = noRerunDecisions(taskDir);
  if (decisions.some(({ mtimeMs }) => since.editedAtMs === null || mtimeMs >= since.editedAtMs))
    return null;
  const note = decisions.length
    ? `${decisions[0].relPath} was written before that change, so it does not cover it`
    : 'artifacts/no-rerun.md records no decision';
  return (
    `step ${item.stepNumber} is not done: ${since.reason}, and ${note}. ` +
    'Rerun the proof, or write artifacts/no-rerun.md with "Decision: no-rerun" and a "Reason:", then mark the step.'
  );
}

module.exports = { otherRunEvidence, rerunRefusal };
