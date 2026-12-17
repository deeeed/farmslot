import type { ReviewDiffSnapshot, Run } from '@farmslot/protocol';

import {
  getProjectField,
  loadSlotVars,
  type ProjectVars,
  SlotConfigError,
  type SlotVars,
} from '../core/config.js';
import { shellQuote } from '../core/tmux.js';
import { execSlotGitCommand } from '../host-services/branch-slot-ops.js';
import { refreshRemoteBaseRef } from '../methods/git.js';
import { captureCurrentReviewSnapshot, unavailableReviewSnapshot } from '../review/snapshots.js';
import { publicationBaseForRun } from '../run-engine/stack-base.js';

const FULL_SHA = /^[a-f0-9]{40}$/iu;

/** The run's slot, or the unavailable snapshot that admits nothing when it has none. */
async function slotOrUnavailable(
  run: Pick<Run, 'slotId'>,
): Promise<{ vars: SlotVars } | { unavailable: ReviewDiffSnapshot }> {
  if (!run.slotId) return { unavailable: unavailableReviewSnapshot('missing-slot') };
  try {
    return { vars: await loadSlotVars(run.slotId) };
  } catch (error) {
    if (!(error instanceof SlotConfigError) || error.code !== 'SLOT_NOT_FOUND') throw error;
    // A removed slot must not make the package impossible to inspect.
    return { unavailable: unavailableReviewSnapshot('slot-load-error', (error as Error).message) };
  }
}

/**
 * The slot HEAD compared with its publication base, with its diff. Package preparation retains
 * the diff and freezes the comparison. Without a slot it is unavailable, which admits nothing.
 */
export async function localPublicationComparison(
  run: Pick<Run, 'slotId'>,
  baseBranch: string,
): Promise<{ snapshot: ReviewDiffSnapshot; diffText?: string }> {
  const slot = await slotOrUnavailable(run);
  let { snapshot, diffText }: { snapshot: ReviewDiffSnapshot; diffText?: string } =
    'unavailable' in slot
      ? { snapshot: slot.unavailable }
      : await captureCurrentReviewSnapshot(slot.vars, { baseRef: baseBranch });
  // The target is captured even when Git cannot supply a diff. This does not
  // make the unavailable snapshot a passing review or bypass its explicit override.
  if (snapshot.source === 'unavailable')
    snapshot = { ...snapshot, baseRef: `origin/${baseBranch}` };
  return { snapshot, diffText };
}

/**
 * Only the identity before-evidence admission reads: the slot HEAD and its merge base with the
 * publication base, refreshed from the remote first, as `git merge-base` proves it. No diff.
 */
async function mergeBaseIdentity(
  run: Pick<Run, 'slotId'>,
  baseBranch: string,
): Promise<ReviewDiffSnapshot> {
  const baseRef = `origin/${baseBranch}`;
  const unavailable = (reason: string, error: string) => ({
    ...unavailableReviewSnapshot(reason, error),
    baseRef,
  });
  const slot = await slotOrUnavailable(run);
  if ('unavailable' in slot) return { ...slot.unavailable, baseRef };
  try {
    // A reused checkout's tracking ref can predate base commits the PR head already contains.
    await refreshRemoteBaseRef(slot.vars.slotId, baseRef);
  } catch (error) {
    // Without the current base nothing is proven, so admission refuses, as before this lookup.
    return unavailable('base-ref-refresh-failed', (error as Error).message);
  }
  let result: Awaited<ReturnType<typeof execSlotGitCommand>>;
  try {
    result = await execSlotGitCommand(
      slot.vars,
      `git rev-parse HEAD && git --no-replace-objects merge-base ${shellQuote(baseRef)} HEAD`,
      { timeout: 10_000 },
    );
  } catch (error) {
    // An unreachable slot proves no merge base. Admission then refuses the before evidence
    // exactly as it did without this lookup, so the completion does not fail here instead.
    return unavailable('slot-exec-error', (error as Error).message);
  }
  const [headSha = '', baseSha = ''] = result.stdout.trim().split('\n');
  if (result.exitCode !== 0 || !FULL_SHA.test(headSha) || !FULL_SHA.test(baseSha))
    return unavailable('base-ref-unavailable', result.stderr || result.stdout);
  return {
    source: 'local-git',
    baseRef,
    baseSha,
    mergeBaseProven: true,
    headSha,
    capturedAt: new Date().toISOString(),
  };
}

/**
 * The comparison a completion admits evidence against: the package's frozen one, else the
 * slot's merge base identity, so a direct completion admits the before evidence package
 * preparation would. A review run, or one that changes no PR, publishes no evidence.
 */
export async function completionPublicationComparison(
  run: Pick<Run, 'flowType' | 'slotId' | 'stack' | 'parentRunId'>,
  options: { publicationComparison?: ReviewDiffSnapshot; suppressPrMutation?: boolean } = {},
  projectVars: Pick<ProjectVars, 'projectJson'> | null,
): Promise<ReviewDiffSnapshot | undefined> {
  if (options.publicationComparison || options.suppressPrMutation || run.flowType === 'review-pr')
    return options.publicationComparison;
  const defaultBranch = projectVars && getProjectField(projectVars.projectJson, 'default_branch');
  return mergeBaseIdentity(run, await publicationBaseForRun(run, defaultBranch));
}
