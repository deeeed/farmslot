// ADR-088: create fields and methods of a run that answers to a lead session.
import type {
  Run,
  RunCloseRecord,
  RunLeadReview,
  RunLeadSession,
  RunUnsavedWork,
  RunUnsavedWorkChoice,
} from '../contracts/index.js';

import { Methods } from './registry.js';

export const RunLeadMethods = {
  review: Methods.RUN_REVIEW,
  close: Methods.RUN_CLOSE,
} as const;

export interface RunLeadCreateParams {
  /**
   * Start a lead-driven run (ADR-088). Fills in dev, interactive, lightweight, native and the
   * `interactive` prepare profile, and refuses a request that names something else.
   */
  interactive?: boolean;
  /** Lead that receives turn and question callbacks. Must belong to the calling principal. */
  parentSession?: RunLeadSession;
}

/** Read-only second opinion on a lead-driven run. The run stays open. */
export interface RunReviewParams {
  runId: string;
  /** Omitted: the project's review block, else a different model family from the worker. */
  reviewer?: { runner: string; model?: string; effort?: string };
}

export interface RunLeadReviewResult {
  run: Run;
  review: RunLeadReview;
}

export interface RunCloseParams {
  runId: string;
  /** Attach this PR and watch its CI. Omitted closes without a PR. */
  prRef?: string;
  /** Omitted refuses when work would be lost. */
  unsavedWork?: RunUnsavedWorkChoice;
}

export type RunCloseResult =
  | { ok: true; run: Run; close: RunCloseRecord }
  | {
      ok: false;
      reason: string;
      /** What the close would lose; the worker is still alive. */
      unsaved?: RunUnsavedWork;
    };
