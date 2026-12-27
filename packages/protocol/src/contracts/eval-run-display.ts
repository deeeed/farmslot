import type { EvalReviewRange } from './eval-review.js';
import type { EvalPackageSourceKind } from './evals.js';

/**
 * What an operator sees an eval trial as. It names the reference answer, so only operator screens
 * may read it: never copy a field into TASK.md, a prompt, a branch, a task directory, an
 * environment variable or a blind capsule input.
 */
export interface EvalRunDisplay {
  caseId: string;
  /** The reference, such as `owner/repo#123`; a case without a PR keeps its own label. */
  caseLabel: string;
  sourceKind: EvalPackageSourceKind;
  sourceRepo?: string;
  sourcePrNumber?: number;
  sourceTitle?: string;
  sourceUrl?: string;
  jiraKey?: string;
  /** The change a review trial reads, by its original commits. */
  reviewRange?: EvalReviewRange;
  /** The label the operator gave the trial; absent for a generated one. */
  trialLabel?: string;
  /** The recipe libraries of this arm; empty when the trial uses its domain's own. */
  armLibraries: string[];
  /** Set for a no-recipe baseline: the trial selected an empty list of libraries. */
  noRecipes?: true;
  /** False for a trial the operator chose to expose. */
  blind: boolean;
  /** First line of the problem that states the task; empty when the case has none. */
  taskSummary: string;
}

/** Where a run, a list row, a list projection or a family summary carries the display metadata. */
export interface EvalRunDisplayCarrier {
  evalDisplay?: EvalRunDisplay;
  engineState?: { evalExperiment?: { display?: EvalRunDisplay } } | null;
}
