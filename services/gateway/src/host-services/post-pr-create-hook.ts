// host-services/post-pr-create-hook.ts — Optional project-declared post_pr_create hook.

import type { Run } from '@farmslot/protocol';

import { loadSlotVars, type ProjectVars } from '../core/config.js';
import { execOnSlot } from '../core/exec.js';
import { withFarmGitConfig } from '../core/farm-git.js';
import { gitPushTimeoutMs } from '../core/git-push-budget.js';
import { expandHook } from '../core/hooks.js';
import { withProjectMachineEnv } from '../core/project-env.js';
import { shellQuote } from '../core/tmux.js';

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;

export interface PostPrCreateHookContext {
  prNumber: number;
  ciRepo: string;
  branch: string;
  baseBranch: string;
  headSha: string;
}

export type PostPrCreateSubstepEmitter = (
  event: 'substep',
  payload: { name: string; detail: string },
) => void;

/**
 * Run the optional `hooks.post_pr_create` command on the slot right after a
 * new PR is created and recorded. Returns the branch HEAD to verify against
 * origin: the new HEAD when the hook cleanly advanced it to a descendant of
 * `context.headSha`, or `context.headSha` otherwise.
 *
 * Non-fatal by design: PR #N is already open and persisted on the run, so a
 * hook failure warns instead of aborting PR body/title/ready finalization.
 */
export async function runPostPrCreateHook(
  run: Run,
  pv: ProjectVars | null,
  context: PostPrCreateHookContext,
  emit: PostPrCreateSubstepEmitter = () => {},
): Promise<string> {
  if (!run.slotId || !pv?.projectJson.hooks?.post_pr_create) return context.headSha;
  const vars = await loadSlotVars(run.slotId);
  const hook = expandHook('post_pr_create', pv.projectJson, vars, pv, {
    pr_number: String(context.prNumber),
    branch: context.branch,
    base_branch: context.baseBranch,
    ci_repo: context.ciRepo,
  });
  if (!hook) return context.headSha;

  emit('substep', {
    name: 'post-pr-create-hook',
    detail: `Running post_pr_create hook for PR #${context.prNumber}`,
  });

  const wrapped = withProjectMachineEnv(
    withFarmGitConfig(`cd ${shellQuote(vars.remoteRepo)} && ${hook}`),
    vars,
    pv.projectJson,
    pv,
    run.domain ?? vars.domain,
  );

  try {
    const timeout = await gitPushTimeoutMs(vars);
    const result = await execOnSlot(vars, wrapped, { timeout });
    if (result.exitCode !== 0) {
      const detail = (result.stderr || result.stdout).trim().slice(-500);
      console.warn(
        `[run-completion] run ${run.id.slice(0, 8)} — post_pr_create hook exited ${result.exitCode} for PR #${context.prNumber}${detail ? `: ${detail}` : ''}; continuing publication so PR #${context.prNumber} is not orphaned`,
      );
      return context.headSha;
    }

    // Batch HEAD lookup and ancestry check into one slot command so we only
    // adopt a descendant commit on the same branch, never a rewind or switch.
    const repo = shellQuote(vars.remoteRepo);
    const approved = shellQuote(context.headSha);
    const probe = await execOnSlot(
      vars,
      `h=$(git -C ${repo} rev-parse HEAD 2>/dev/null) || exit 0; ` +
        `printf 'HEAD=%s\\n' "$h"; ` +
        `if [ -n "$h" ] && [ "$h" != ${approved} ] && ` +
        `git -C ${repo} merge-base --is-ancestor ${approved} "$h" 2>/dev/null; ` +
        `then printf 'ANCESTOR=1\\n'; fi`,
      { timeout: 15_000 },
    );
    const lines = probe.stdout.trim().split('\n');
    const afterHead = lines
      .find((line) => line.startsWith('HEAD='))
      ?.slice('HEAD='.length)
      .trim();
    const isDescendant = lines.includes('ANCESTOR=1');
    if (afterHead && FULL_SHA_RE.test(afterHead) && afterHead !== context.headSha) {
      if (isDescendant) {
        return afterHead;
      }
      console.warn(
        `[run-completion] run ${run.id.slice(0, 8)} — post_pr_create moved HEAD to ${afterHead.slice(0, 12)}, which is not a descendant of ${context.headSha.slice(0, 12)}; keeping approved HEAD`,
      );
    }
  } catch (err) {
    // Expected recovery: PR #N is already created and recorded on the run.
    // A transient post_pr_create hook failure must warn rather than aborting
    // body rewrite / ready transition and leaving a newly opened PR orphaned.
    console.warn(
      `[run-completion] run ${run.id.slice(0, 8)} — post_pr_create hook failed for PR #${context.prNumber}: ${err instanceof Error ? err.message : String(err)}; continuing publication`,
    );
  }
  return context.headSha;
}
