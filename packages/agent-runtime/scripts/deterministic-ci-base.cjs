const { spawnSync } = require('node:child_process');

/** Only source-fix roles inherit a gateway base ref that a later rebase can orphan. */
const ROLE_FIX_CHECKLISTS = new Set(['REVIEW-FIX.md', 'CI-FIX.md']);

/** The exact prefix the gateway's localCheckWithBaseRef freezes around a commit SHA. */
const CI_BASE_REF_PREFIX = /^export FARMSLOT_CI_BASE_REF='([0-9a-f]{40}|[0-9a-f]{64})'\n([\s\S]+)$/;

function splitCiBaseRef(command) {
  const match = CI_BASE_REF_PREFIX.exec(command ?? '');
  return match ? { ref: match[1], command: match[2] } : null;
}

/**
 * The frozen role-fix check to run unscoped because a rebase left its base ref
 * outside HEAD's history, or null to run the frozen command verbatim. Blind and
 * primary checklists always keep their pinned base. Throws on any Git failure
 * other than "the ref is unknown or not an ancestor".
 */
function orphanedCiBaseRef(checkout, checklist, command) {
  if (!ROLE_FIX_CHECKLISTS.has(checklist)) return null;
  const split = splitCiBaseRef(command);
  if (!split) return null;
  const git = (args) => spawnSync('git', args, { cwd: checkout, encoding: 'utf8' });
  if (git(['rev-parse', '--verify', '-q', 'HEAD^{commit}']).status !== 0)
    throw new Error('Cannot read HEAD to verify FARMSLOT_CI_BASE_REF');
  const known = git(['rev-parse', '--verify', '-q', `${split.ref}^{commit}`]).status;
  if (known !== 0 && known !== 1) throw new Error('Cannot resolve FARMSLOT_CI_BASE_REF');
  if (known === 0) {
    const ancestor = git(['merge-base', '--is-ancestor', split.ref, 'HEAD']).status;
    if (ancestor === 0) return null;
    if (ancestor !== 1) throw new Error('Cannot verify FARMSLOT_CI_BASE_REF ancestry');
  }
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

module.exports = { ROLE_FIX_CHECKLISTS, splitCiBaseRef, orphanedCiBaseRef };
