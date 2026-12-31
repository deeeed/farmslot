// ADR-088: what `run close` does with the work it finds. Pure, so the whole table is testable.
import type { RunUnsavedWork, RunUnsavedWorkChoice } from '@farmslot/protocol';

export interface LeadCloseState extends RunUnsavedWork {
  /** Why it is unknown whether the commits are published. */
  unverified?: string;
}

export type LeadCloseDecision =
  | { close: false; reason: string }
  | {
      close: true;
      /** Save the uncommitted files as a patch before they go. */
      savePatch: boolean;
      keepBranch: boolean;
      /** The close deletes commits that exist nowhere else. */
      discardsCommits: boolean;
    };

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

export function decideLeadClose(
  state: LeadCloseState,
  choice: RunUnsavedWorkChoice | undefined,
  linksPr: boolean,
): LeadCloseDecision {
  const unpublished = state.commits.length > 0 || Boolean(state.unverified);
  if (linksPr && choice === 'discard' && unpublished)
    return {
      close: false,
      reason:
        'A PR keeps the branch, so its unpushed commits cannot be discarded. Push them first.',
    };
  if (!choice && (state.files.length || unpublished)) {
    const lost = [
      ...(state.files.length ? [count(state.files.length, 'uncommitted file')] : []),
      ...(state.commits.length ? [count(state.commits.length, 'unpushed commit')] : []),
      ...(state.unverified && !state.commits.length
        ? [`commits whose publication is unknown (${state.unverified})`]
        : []),
    ];
    return {
      close: false,
      reason: `Closing would lose ${lost.join(' and ')}. Ask the worker to commit and push, or close with --keep or --discard.`,
    };
  }
  return {
    close: true,
    savePatch: choice === 'keep' && state.files.length > 0,
    keepBranch: linksPr || choice === 'keep',
    discardsCommits: choice === 'discard' && unpublished,
  };
}
