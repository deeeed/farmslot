// host-services/post-pr-create-hook.ts — Optional project-declared post_pr_create hook.

import type { Run } from '@farmslot/protocol';

import { loadSlotVars, type ProjectVars, type SlotVars } from '../core/config.js';
import { execOnSlot } from '../core/exec.js';
import { withFarmGitConfig } from '../core/farm-git.js';
import { gitPushTimeoutMs } from '../core/git-push-budget.js';
import { expandHook } from '../core/hooks.js';
import { withProjectMachineEnv } from '../core/project-env.js';
import { shellQuote } from '../core/tmux.js';

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const CHANGELOG_FILE_RE = /(^|\/)CHANGELOG\.md$/i;

export type PostPrCreateSignatureVerifier = (
  vars: SlotVars,
  baseRef: string,
  headRef: string,
) => Promise<void>;

export interface PostPrCreateHookContext {
  prNumber: number;
  ciRepo: string;
  branch: string;
  baseBranch: string;
  headSha: string;
  verifySignatures?: PostPrCreateSignatureVerifier;
}

export interface PostPrCreateHookResult {
  headSha: string;
  adopted: boolean;
  completed: boolean;
}

export interface PostPrCreateHeadVerification {
  adopted: boolean;
  headSha: string;
  reason: string | null;
}

export type PostPrCreateSubstepEmitter = (
  event: 'substep',
  payload: { name: string; detail: string },
) => void;

/**
 * Verify that `refs/heads/<branch>` on the slot (and on `origin`) advanced
 * from `approvedHead` solely via changelog-only descendant commit(s) that also
 * satisfy the publication signature policy.
 */
export async function verifyAdoptedPostPrCreateHead(
  vars: SlotVars,
  branch: string,
  approvedHead: string,
  options: {
    expectedHead?: string;
    verifySignatures?: PostPrCreateSignatureVerifier;
  } = {},
): Promise<PostPrCreateHeadVerification> {
  const repo = shellQuote(vars.remoteRepo);
  const ref = `refs/heads/${branch}`;
  const quotedRef = shellQuote(ref);
  const approved = shellQuote(approvedHead);

  // Batch local branch ref, origin ls-remote, ancestry, and changed-file diff
  // into one slot command so verification stays fast and never reads detached HEAD.
  const probe = await execOnSlot(
    vars,
    withFarmGitConfig(
      `local_sha=$(git -C ${repo} rev-parse --verify --quiet ${quotedRef} 2>/dev/null || true); ` +
        `remote_sha=$(git -C ${repo} ls-remote --exit-code origin ${quotedRef} 2>/dev/null | awk -v ref=${quotedRef} '$2 == ref { print $1; exit }'); ` +
        `printf 'LOCAL=%s\\nREMOTE=%s\\n' "$local_sha" "$remote_sha"; ` +
        `if [ -n "$local_sha" ] && [ "$local_sha" != ${approved} ]; then ` +
        `if git -C ${repo} merge-base --is-ancestor ${approved} "$local_sha" 2>/dev/null; then printf 'ANCESTOR=1\\n'; fi; ` +
        `printf 'FILES_BEGIN\\n'; ` +
        `git -C ${repo} diff --name-only ${approved} "$local_sha" 2>/dev/null || true; ` +
        `printf 'FILES_END\\n'; ` +
        `fi`,
    ),
    { timeout: 30_000 },
  );

  const lines = probe.stdout.split('\n');
  const localSha = lines
    .find((line) => line.startsWith('LOCAL='))
    ?.slice('LOCAL='.length)
    .trim();
  const remoteSha = lines
    .find((line) => line.startsWith('REMOTE='))
    ?.slice('REMOTE='.length)
    .trim();
  const isDescendant = lines.includes('ANCESTOR=1');

  if (!localSha || !FULL_SHA_RE.test(localSha)) {
    return {
      adopted: false,
      headSha: approvedHead,
      reason: `branch ref ${ref} could not be resolved`,
    };
  }
  if (localSha === approvedHead) {
    return { adopted: false, headSha: approvedHead, reason: null };
  }
  if (options.expectedHead && localSha !== options.expectedHead) {
    return {
      adopted: false,
      headSha: approvedHead,
      reason: `branch ref ${ref} is at ${localSha.slice(0, 12)}, expected ${options.expectedHead.slice(0, 12)}`,
    };
  }
  if (!isDescendant) {
    return {
      adopted: false,
      headSha: approvedHead,
      reason: `${ref} moved to ${localSha.slice(0, 12)}, which is not a descendant of ${approvedHead.slice(0, 12)}`,
    };
  }
  if (!remoteSha || remoteSha !== localSha) {
    return {
      adopted: false,
      headSha: approvedHead,
      reason: `origin ${ref} (${remoteSha ? remoteSha.slice(0, 12) : 'missing'}) does not match local ${localSha.slice(0, 12)}`,
    };
  }

  const filesBegin = lines.indexOf('FILES_BEGIN');
  const filesEnd = lines.indexOf('FILES_END', filesBegin + 1);
  const changedFiles =
    filesBegin >= 0 && filesEnd > filesBegin
      ? lines
          .slice(filesBegin + 1, filesEnd)
          .map((line) => line.trim())
          .filter(Boolean)
      : [];
  if (changedFiles.length === 0) {
    return {
      adopted: false,
      headSha: approvedHead,
      reason: `commit ${localSha.slice(0, 12)} has no changelog file diff`,
    };
  }
  const nonChangelog = changedFiles.filter((file) => !CHANGELOG_FILE_RE.test(file));
  if (nonChangelog.length > 0) {
    return {
      adopted: false,
      headSha: approvedHead,
      reason: `commit ${localSha.slice(0, 12)} modified non-changelog file(s): ${nonChangelog.join(', ')}`,
    };
  }

  if (options.verifySignatures) {
    try {
      await options.verifySignatures(vars, approvedHead, localSha);
    } catch (err) {
      return {
        adopted: false,
        headSha: approvedHead,
        reason: `signature verification failed for ${localSha.slice(0, 12)}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  return { adopted: true, headSha: localSha, reason: null };
}

/**
 * Run the optional `hooks.post_pr_create` command on the slot right after a
 * new PR is created and recorded. Publication metadata is passed strictly via
 * shell-quoted environment variables (`FARMSLOT_PR_NUMBER`, `FARMSLOT_BRANCH`,
 * `FARMSLOT_BASE_BRANCH`, `FARMSLOT_CI_REPO`, `FARMSLOT_REPO`) — never raw
 * shell template interpolation.
 *
 * Non-fatal by design: PR #N is already open and persisted on the run, so a
 * hook setup or execution failure warns instead of aborting PR body/title/ready
 * finalization.
 */
export async function runPostPrCreateHook(
  run: Run,
  pv: ProjectVars | null,
  context: PostPrCreateHookContext,
  emit: PostPrCreateSubstepEmitter = () => {},
): Promise<PostPrCreateHookResult> {
  if (!run.slotId || !pv?.projectJson.hooks?.post_pr_create) {
    return { headSha: context.headSha, adopted: false, completed: true };
  }

  try {
    const vars = await loadSlotVars(run.slotId);
    const hook = expandHook('post_pr_create', pv.projectJson, vars, pv);
    if (!hook) {
      return { headSha: context.headSha, adopted: false, completed: true };
    }

    emit('substep', {
      name: 'post-pr-create-hook',
      detail: `Running post_pr_create hook for PR #${context.prNumber}`,
    });

    const envPrefix = [
      `FARMSLOT_PR_NUMBER=${shellQuote(String(context.prNumber))}`,
      `FARMSLOT_BRANCH=${shellQuote(context.branch)}`,
      `FARMSLOT_BASE_BRANCH=${shellQuote(context.baseBranch)}`,
      `FARMSLOT_CI_REPO=${shellQuote(context.ciRepo)}`,
      `FARMSLOT_REPO=${shellQuote(vars.remoteRepo)}`,
    ].join(' ');
    const wrapped = withProjectMachineEnv(
      withFarmGitConfig(`cd ${shellQuote(vars.remoteRepo)} && export ${envPrefix} && ${hook}`),
      vars,
      pv.projectJson,
      pv,
      run.domain ?? vars.domain,
    );

    const timeout = await gitPushTimeoutMs(vars);
    const result = await execOnSlot(vars, wrapped, { timeout });
    if (result.exitCode !== 0) {
      const detail = (result.stderr || result.stdout).trim().slice(-500);
      console.warn(
        `[run-completion] run ${run.id.slice(0, 8)} — post_pr_create hook exited ${result.exitCode} for PR #${context.prNumber}${detail ? `: ${detail}` : ''}; continuing publication so PR #${context.prNumber} is not orphaned`,
      );
      return { headSha: context.headSha, adopted: false, completed: false };
    }

    const verification = await verifyAdoptedPostPrCreateHead(
      vars,
      context.branch,
      context.headSha,
      { verifySignatures: context.verifySignatures },
    );
    if (verification.adopted) {
      return { headSha: verification.headSha, adopted: true, completed: true };
    }
    if (verification.reason) {
      console.warn(
        `[run-completion] run ${run.id.slice(0, 8)} — post_pr_create head not adopted: ${verification.reason}; keeping approved HEAD`,
      );
    }
    return { headSha: context.headSha, adopted: false, completed: true };
  } catch (err) {
    // Expected recovery: PR #N is already created and recorded on the run.
    // A transient post_pr_create setup or execution failure must warn rather
    // than aborting body rewrite / ready transition and orphaning the PR.
    console.warn(
      `[run-completion] run ${run.id.slice(0, 8)} — post_pr_create hook failed for PR #${context.prNumber}: ${err instanceof Error ? err.message : String(err)}; continuing publication`,
    );
    return { headSha: context.headSha, adopted: false, completed: false };
  }
}
