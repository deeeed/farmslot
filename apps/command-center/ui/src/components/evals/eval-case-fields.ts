import { html, nothing } from 'lit';

import {
  EVAL_TASK_PROFILES,
  evalCaseSplit,
  type EvalDatasetCase,
  type EvalReviewRange,
  type EvalTaskProfile,
} from '@farmslot/protocol';

import { renderChoiceButtons } from '../shared/planning-choice-buttons.js';

const PROFILE_HELP: Record<EvalTaskProfile, string> = {
  'fix-bug': 'Repair a reported bug. Scored against the original fix.',
  dev: 'Build a feature or change. Scored against the original work.',
  proof: 'Prove acceptance criteria on a pinned head. No source change.',
  review: 'Review a pinned base to head change. Scored on the findings; no source change.',
};

export function renderProfileBadge(profile: EvalTaskProfile) {
  return html`<span class="profile-badge ${profile}" title=${PROFILE_HELP[profile]}
    >${profile}</span
  >`;
}

export function renderSplitBadge(split: string) {
  return split ? html`<span class="split-badge" title="Dataset split">${split}</span>` : nothing;
}

export function renderTaskProfileChoice(
  value: EvalTaskProfile,
  onSelect: (profile: EvalTaskProfile) => void,
  unavailable: readonly EvalTaskProfile[] = [],
) {
  return renderChoiceButtons({
    options: EVAL_TASK_PROFILES,
    value,
    titles: PROFILE_HELP,
    ariaLabel: 'Task profile',
    testId: 'eval-task-profile',
    keys: true,
    unavailable,
    onSelect,
  });
}

/** The two commits only a review case is asked for. */
export function renderReviewFields(
  profile: EvalTaskProfile,
  range: Partial<EvalReviewRange>,
  set: (patch: Partial<EvalReviewRange>) => void,
) {
  if (profile !== 'review') return nothing;
  return html`<label
      >Base commit
      <input
        data-testid="eval-review-base"
        placeholder="Full commit id the change starts from"
        .value=${range.baseCommit ?? ''}
        @input=${(event: InputEvent) =>
          set({ baseCommit: (event.target as HTMLInputElement).value.trim() })}
    /></label>
    <label
      >Head commit
      <input
        data-testid="eval-review-head"
        placeholder="Full id of the last commit to review"
        .value=${range.headCommit ?? ''}
        @input=${(event: InputEvent) =>
          set({ headCommit: (event.target as HTMLInputElement).value.trim() })}
    /></label>`;
}

/** What only a proof case is asked for. */
export function renderProofFields(
  profile: EvalTaskProfile,
  criteria: string,
  qaProfile: string,
  set: { criteria: (value: string) => void; qaProfile: (value: string) => void },
) {
  if (profile !== 'proof') return nothing;
  return html`<label class="wide"
      >Acceptance criteria, one per line
      <textarea
        rows="3"
        .value=${criteria}
        @input=${(event: InputEvent) => set.criteria((event.target as HTMLTextAreaElement).value)}
      ></textarea>
    </label>
    <label
      >QA profile
      <input
        placeholder="Profile id from the project"
        .value=${qaProfile}
        @input=${(event: InputEvent) => set.qaProfile((event.target as HTMLInputElement).value)}
    /></label>`;
}

/** How many cases each split holds. */
export function renderSplitCounts(cases: readonly EvalDatasetCase[]) {
  const counts = new Map<string, number>();
  for (const entry of cases) {
    const split = evalCaseSplit(entry);
    if (split) counts.set(split, (counts.get(split) ?? 0) + 1);
  }
  return [...counts].map(([split, count]) => renderSplitBadge(`${split} ${count}`));
}
