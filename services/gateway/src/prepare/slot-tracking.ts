import { realpathSync } from 'node:fs';
import path from 'node:path';

import {
  DEFAULT_BRANCH,
  type DefaultBranchProbe,
  defaultBranchProbeCommand,
  type ExecResult,
  isSlotIdleBranch,
  readDefaultBranchProbe,
  remoteBranchRefspec,
  type ResetSlotRepoToIdleOptions,
  resolveSlotTrackingBranch,
  SLOT_DESTRUCTIVE_OPS,
  type SlotDestructiveOp,
  type SlotIdleResetResult,
  type SlotTrackingProjectConfig,
  type SlotTrackingSlotContext,
} from '@farmslot/protocol';

import { withFarmGitConfig } from '../core/farm-git.js';
import {
  expandTemplate,
  getProjectField,
  loadProjectVars,
  type ProjectVars,
  type RawProjectJson,
  type SlotVars,
  updateSlotStatus,
} from '../core/index.js';
import { isLocal } from '../core/locality.js';
import { shellQuote } from '../core/tmux.js';
import { execSlotGitCommand } from '../host-services/branch-slot-ops.js';
import { farmslotRoot } from '../projects/repo-root.js';
import type { StartRefResolution } from '../projects/start-ref-resolution.js';
import { mutateSlotGit } from '../run-lifecycle/validation-run-commits.js';

import {
  CLEAR_INDEX_FLAGS_COMMAND,
  gitMaintenanceNotes,
  PRE_FETCH_CLEANUP_COMMAND,
  REFRESH_INDEX_AND_UNLOCK_COMMAND,
} from './git-cleanup-commands.js';
import { alreadyIdle, IDLE_STATE_MARKER, idleStateCommand, parseIdleState } from './idle-state.js';

export type MergeMainStrategy = 'merge' | 'rebase';

export { isSlotIdleBranch, remoteBranchRefspec, resolveSlotTrackingBranch };

export function worktreeBaseResetRef(
  defaultBranch: string,
  resolvedStartRef: StartRefResolution | null,
): string {
  return resolvedStartRef?.resolvedSha ?? `origin/${defaultBranch}`;
}

export function resolveMergeMainStrategy(
  projectJson: RawProjectJson,
  override?: MergeMainStrategy,
): MergeMainStrategy {
  if (override === 'merge' || override === 'rebase') return override;
  const configured = getProjectField(projectJson, 'merge_main_strategy');
  return configured === 'rebase' ? 'rebase' : 'merge';
}

/** review-pr never rebases in prepare — optional integrate-main uses merge commits only. */
export function resolvePrepareMergeMainStrategy(
  projectJson: RawProjectJson,
  flowType: string | undefined,
  override?: MergeMainStrategy,
): MergeMainStrategy {
  if (flowType === 'review-pr') return 'merge';
  return resolveMergeMainStrategy(projectJson, override);
}

/** review-pr prepare treats integration conflicts as warnings, not hard failures. */
export function shouldSoftFailPrepareIntegration(flowType: string | undefined): boolean {
  return flowType === 'review-pr';
}

function projectTrackingConfig(
  projectJson: RawProjectJson,
  defaultBranch: string,
): SlotTrackingProjectConfig {
  return {
    defaultBranch,
    slotTrackingBranch: getProjectField(projectJson, 'slot_tracking_branch'),
  };
}

function slotTrackingContext(vars: SlotVars): SlotTrackingSlotContext {
  return { session: vars.session, slotId: vars.slotId };
}

export function resolveSlotTrackingBranchFromProject(
  projectJson: RawProjectJson,
  slotVars: SlotVars,
  projectVars: ProjectVars | undefined,
  linkedWorktree: boolean,
): string {
  const defaultBranch = getProjectField(projectJson, 'default_branch') || DEFAULT_BRANCH;
  if (!linkedWorktree) return defaultBranch;

  const template = getProjectField(projectJson, 'slot_tracking_branch');
  if (template) {
    return expandTemplate(template, slotVars, projectVars);
  }

  return resolveSlotTrackingBranch(
    projectTrackingConfig(projectJson, defaultBranch),
    slotTrackingContext(slotVars),
    true,
    defaultBranch,
  );
}

/** Linked worktrees use a .git *file* pointing at the main repo's worktree metadata. */
export function isLinkedGitWorktreeMarker(stdout: string): boolean {
  return stdout.trim() === 'linked';
}

export async function detectLinkedWorktree(vars: SlotVars): Promise<boolean> {
  const linkedWorktreeR = await execSlotGitCommand(
    vars,
    `test -f ${shellQuote(path.join(vars.remoteRepo, '.git'))} && echo linked || echo primary`,
  );
  return isLinkedGitWorktreeMarker(linkedWorktreeR.stdout);
}

/** Probe the slot repo for whether prepare can check out `defaultBranch`. */
export async function probeDefaultBranch(
  vars: SlotVars,
  defaultBranch: string,
  options?: { timeout?: number },
): Promise<DefaultBranchProbe> {
  const output = await execSlotGitCommand(
    vars,
    withFarmGitConfig(defaultBranchProbeCommand(vars.remoteRepo, defaultBranch)),
    options,
  );
  return readDefaultBranchProbe(output, defaultBranch);
}

/**
 * Re-read a slot's saved repo verdict after its Git changed underneath it (a
 * blind trial restore or a reclaim). An unreadable probe leaves the saved one.
 */
export async function reprobeSlotRepoBlocker(vars: SlotVars): Promise<DefaultBranchProbe> {
  const { projectJson } = await loadProjectVars(vars.projectName);
  const observedAt = new Date().toISOString();
  const probe = await probeDefaultBranch(
    vars,
    getProjectField(projectJson, 'default_branch') || DEFAULT_BRANCH,
  );
  // The fleet keeps the newer observation; see repoVerdict in methods/fleet.ts.
  if (probe.readable)
    await updateSlotStatus(vars.slotId, {
      repo_blocker: probe.blocker,
      repo_observed_at: observedAt,
    });
  return probe;
}

export type { ResetSlotRepoToIdleOptions, SlotIdleResetResult };

/**
 * True when a slot's repo is the gateway's OWN operator root — i.e. the
 * control-plane checkout the gateway process runs from. Happens when a pool
 * slot uses `repo: "."` (resolved against farmslotRoot in core/config) or an
 * explicit operator path like a `*-fs-main` slot. Only meaningful for local
 * slots; a remote node that happens to share the path string is a different
 * filesystem and is not the operator's repo.
 */
export async function isOperatorRootSlot(vars: SlotVars): Promise<boolean> {
  if (!isLocal(vars.host, vars.machine)) return false;
  // Resolve symlinks too — a slot repo pointing at a symlink to the operator
  // root must still be caught. realpathSync throws when the path does not exist
  // yet (e.g. an uncreated worktree); fall back to lexical resolution then.
  const canonical = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const opRoot = canonical(farmslotRoot());
  // Exact (or symlinked) match — the cheap path, no git needed.
  if (canonical(vars.remoteRepo) === opRoot) return true;
  // Subdirectory-of-operator case: a slot pointing at any directory INSIDE the
  // operator checkout (e.g. `repo: "services/gateway"`) shares the same git
  // worktree, so `git -C <subdir> reset --hard` still nukes the operator tree.
  // Resolve the slot repo's owning worktree root and compare. This correctly
  // ALLOWS nested separate repos (projects/<name>, which have their own root)
  // and sibling linked worktrees (farmslot-wt/..., a different root).
  const top = (
    await execSlotGitCommand(
      vars,
      withFarmGitConfig(
        `git -C ${shellQuote(vars.remoteRepo)} rev-parse --show-toplevel 2>/dev/null`,
      ),
    )
  ).stdout.trim();
  return top.length > 0 && canonical(top) === opRoot;
}

/**
 * Guard every destructive slot-lifecycle entry point (idle-reset, refresh,
 * prepare, recycle/release). These run `git reset --hard origin/<default>` +
 * `git clean -fd` on the slot repo; if the slot resolves to the operator root
 * they would wipe the control-plane's own working tree (uncommitted work, no
 * stash to recover from) on a fleet-refresh / idle-reset / dispatch timer. Fail
 * hard so the misconfigured slot is surfaced instead of silently nuking the repo.
 */
export async function assertSlotNotOperatorRoot(
  vars: SlotVars,
  operation: SlotDestructiveOp,
): Promise<void> {
  if (await isOperatorRootSlot(vars)) {
    throw new Error(
      `Refusing to ${operation} slot ${vars.slotId}: its repo (${vars.remoteRepo}) is the gateway's own operator root. ` +
        `Point this slot at a dedicated worktree (e.g. farmslot-wt/...) instead of the control-plane repo.`,
    );
  }
}

interface IdleResetOptions extends ResetSlotRepoToIdleOptions {
  /** Recheck the caller's content/owner confirmation after the network fetch. */
  verifyWork?: () => Promise<void>;
  /**
   * False reuses the origin/<default> the slot already fetched (release: the next prepare
   * fetches before any work starts). A slot that never fetched it still fetches.
   */
  fetch?: boolean;
  /** Times each slot command, named by operation; prepare streams these as git sub-steps. */
  time?: IdleResetTimer;
}

export type IdleResetTimer = <T extends Pick<ExecResult, 'exitCode'>>(
  operation: string,
  execute: () => Promise<T>,
  scope?: 'command' | 'guarded-mutation',
) => Promise<T>;

export async function resetSlotRepoToIdle(
  vars: SlotVars,
  projectJson: RawProjectJson,
  projectVars: ProjectVars | undefined,
  defaultBranch: string,
  options?: IdleResetOptions,
): Promise<SlotIdleResetResult & { unchanged: boolean }> {
  await assertSlotNotOperatorRoot(vars, SLOT_DESTRUCTIVE_OPS.idleReset);
  const repo = shellQuote(vars.remoteRepo);
  const time: IdleResetTimer = options?.time ?? ((_operation, execute) => execute());
  const baseRef = `origin/${defaultBranch}`;
  // The fetch reports the post-fetch repo state in the same call: one node round trip.
  const fetchAndInspect = () =>
    time('idle-fetch', () =>
      execSlotGitCommand(
        vars,
        withFarmGitConfig(
          `cd ${repo} && { ${PRE_FETCH_CLEANUP_COMMAND}; } && git fetch origin ${shellQuote(remoteBranchRefspec(defaultBranch))} && { ${idleStateCommand(defaultBranch)}; }`,
        ),
      ),
    );
  let fetched =
    options?.fetch === false
      ? await time('idle-inspect', () =>
          execSlotGitCommand(
            vars,
            // The same lock and maintenance repair as a fetch: a killed fetch's stale ref lock
            // would otherwise block the next prepare's fetch.
            withFarmGitConfig(
              `cd ${repo} && { ${PRE_FETCH_CLEANUP_COMMAND}; } && { ${idleStateCommand(defaultBranch)}; }`,
            ),
          ),
        )
      : await fetchAndInspect();
  if (options?.fetch === false && fetched.exitCode === 0 && !parseIdleState(fetched.stdout)?.base)
    fetched = await fetchAndInspect();
  for (const note of gitMaintenanceNotes(fetched.stdout.split(IDLE_STATE_MARKER)[0] ?? ''))
    console.log(`[slot] ${vars.slotId}: git maintenance: ${note}`);
  const state = parseIdleState(fetched.stdout);
  if (fetched.exitCode !== 0 || !state)
    throw new Error(
      `git fetch origin ${defaultBranch} failed on ${vars.slotId}: ${fetched.stderr || fetched.stdout}`,
    );
  const linkedWorktree = options?.linkedWorktree ?? state.linked;
  const trackingBranch = resolveSlotTrackingBranchFromProject(
    projectJson,
    vars,
    projectVars,
    linkedWorktree,
  );
  const target = linkedWorktree ? trackingBranch : defaultBranch;
  const currentBranch = state.branch;
  // Recovery callers carry guards and confirmations; only a plain reset may skip its own work.
  if (!options?.expect && !options?.verifyWork && alreadyIdle(state, target, defaultBranch))
    return { trackingBranch, previousBranch: currentBranch, linkedWorktree, unchanged: true };
  await options?.verifyWork?.();
  const expect = options?.expect;
  const guards = expect
    ? [
        `[ "$(git rev-parse HEAD)" = ${shellQuote(expect.headSha)} ]`,
        ...Object.entries(expect.branches ?? {}).map(([branch, sha]) =>
          sha
            ? `[ "$(git rev-parse --verify --quiet ${shellQuote(`refs/heads/${branch}`)})" = ${shellQuote(sha)} ]`
            : `! git rev-parse --verify --quiet ${shellQuote(`refs/heads/${branch}`)} >/dev/null`,
        ),
      ]
    : [];
  const guard = (checks: string[]) =>
    checks.length
      ? `{ ${checks.join(' && ')}; } || { echo 'Git changed since inspection; reset refused' >&2; exit 42; }`
      : ':';
  // The expected refs are checked in the destructive command, after the slow fetch.
  const expectedTarget =
    expect?.branches?.[target] ?? (currentBranch === target ? expect?.headSha : undefined);
  const script = [
    `cd ${repo}`,
    guard(guards),
    `git remote set-head origin ${shellQuote(defaultBranch)}`,
    `[ "$(git symbolic-ref refs/remotes/origin/HEAD)" = ${shellQuote(`refs/remotes/origin/${defaultBranch}`)} ]`,
    `base=$(git rev-parse ${shellQuote(baseRef)})`,
    `{ ${REFRESH_INDEX_AND_UNLOCK_COMMAND}; }`,
    `{ ${CLEAR_INDEX_FLAGS_COMMAND}; }`,
    `{ ${REFRESH_INDEX_AND_UNLOCK_COMMAND}; git reset --hard HEAD; }`,
    'git clean -fd',
    guard(guards),
    `if [ "$(git symbolic-ref --quiet --short HEAD)" != ${shellQuote(target)} ]; then if git show-ref --verify --quiet ${shellQuote(`refs/heads/${target}`)}; then git checkout ${shellQuote(target)}; else git checkout -b ${shellQuote(target)} "$base"; fi; fi`,
    ...(expect
      ? [
          guard([
            `[ "$(git rev-parse HEAD)" = ${expectedTarget ? shellQuote(expectedTarget) : '"$base"'} ]`,
            `[ "$(git symbolic-ref --short HEAD)" = ${shellQuote(target)} ]`,
          ]),
        ]
      : []),
    `{ ${REFRESH_INDEX_AND_UNLOCK_COMMAND}; git reset --hard "$base"; }`,
  ].join(' && ');
  const reset = await time(
    'idle-reset',
    () =>
      mutateSlotGit(
        vars,
        projectJson,
        {
          defaultBranch,
          targetBranches: [target],
          targetTrees: [baseRef],
          verifyWork: options?.verifyWork,
        },
        script,
        execSlotGitCommand,
      ),
    'guarded-mutation',
  );
  if (reset.exitCode !== 0)
    throw new Error(`Idle reset refused on ${vars.slotId}: ${reset.stderr || reset.stdout}`);
  return { trackingBranch, previousBranch: currentBranch, linkedWorktree, unchanged: false };
}

export function slotIdleResetStepDetail(
  result: SlotIdleResetResult & { unchanged?: boolean },
  defaultBranch: string,
): string {
  if (result.unchanged)
    return `Already idle on ${result.previousBranch} @ origin/${defaultBranch}; nothing to reset`;
  if (result.linkedWorktree) {
    if (result.previousBranch === result.trackingBranch) {
      return `Already on ${result.trackingBranch} @ origin/${defaultBranch}`;
    }
    return `Returned to ${result.trackingBranch} @ origin/${defaultBranch} (was ${result.previousBranch})`;
  }
  if (result.previousBranch === defaultBranch) {
    return `Already on ${defaultBranch} @ origin/${defaultBranch}`;
  }
  return `Returned to ${defaultBranch} @ origin/${defaultBranch} (was ${result.previousBranch})`;
}
