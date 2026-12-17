const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

/** Only source-fix roles inherit a gateway base ref that a later rebase can orphan. */
const ROLE_FIX_CHECKLISTS = new Set(['REVIEW-FIX.md', 'CI-FIX.md']);

/** The exact prefix the gateway's localCheckWithBaseRef freezes around a commit SHA. */
const CI_BASE_REF_PREFIX = /^export FARMSLOT_CI_BASE_REF='([0-9a-f]{40}|[0-9a-f]{64})'\n([\s\S]+)$/;

function splitCiBaseRef(command) {
  const match = CI_BASE_REF_PREFIX.exec(command ?? '');
  return match ? { ref: match[1], command: match[2] } : null;
}

function deterministicCheckout(taskDir) {
  for (const cwd of [taskDir, process.cwd()]) {
    const result = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' });
    if (result.status === 0 && result.stdout.trim()) return fs.realpathSync(result.stdout.trim());
  }
  throw new Error(
    'Deterministic checks require a Git checkout. Invoke mark from the target checkout.',
  );
}

/**
 * Whether `ref` is in the task checkout's HEAD history: false when the ref is
 * unknown or not an ancestor. Throws when Git cannot answer (no checkout, an
 * unreadable HEAD, a spawn failure or any other Git error).
 */
function baseRefIsAncestor(taskDir, ref) {
  const cwd = deterministicCheckout(taskDir);
  const git = (args) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
    if (result.error) throw result.error;
    return result.status;
  };
  if (git(['rev-parse', '--verify', '-q', 'HEAD^{commit}']) !== 0)
    throw new Error('Cannot read HEAD to verify FARMSLOT_CI_BASE_REF');
  const known = git(['rev-parse', '--verify', '-q', `${ref}^{commit}`]);
  if (known === 1) return false;
  if (known !== 0) throw new Error('Cannot resolve FARMSLOT_CI_BASE_REF');
  const ancestor = git(['merge-base', '--is-ancestor', ref, 'HEAD']);
  if (ancestor !== 0 && ancestor !== 1)
    throw new Error('Cannot verify FARMSLOT_CI_BASE_REF ancestry');
  return ancestor === 0;
}

/**
 * The frozen role-fix check to run unscoped because a rebase left its base ref
 * outside HEAD's history, or null to run the frozen command verbatim. Blind and
 * primary checklists always keep their pinned base.
 */
function orphanedCiBaseRef(taskDir, checklist, command) {
  if (!ROLE_FIX_CHECKLISTS.has(checklist)) return null;
  const split = splitCiBaseRef(command);
  if (!split || baseRefIsAncestor(taskDir, split.ref)) return null;
  const env = { ...process.env };
  delete env.FARMSLOT_CI_BASE_REF;
  return {
    ...split,
    env,
    note:
      `Pre-rebase FARMSLOT_CI_BASE_REF=${split.ref} is no longer an ancestor of HEAD; ` +
      'running the unscoped check command instead.\n',
  };
}

module.exports = {
  ROLE_FIX_CHECKLISTS,
  splitCiBaseRef,
  deterministicCheckout,
  baseRefIsAncestor,
  orphanedCiBaseRef,
};
