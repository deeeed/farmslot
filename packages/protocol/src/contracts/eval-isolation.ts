/** Caller choice for a `dev`/`fix-bug` trial's worker checkout. Proof trials always use the capsule. */
export type EvalTrialIsolationRequest = 'capsule' | 'exposed';

/** Gateway record of a capsule trial's isolated Git and worker boundary. */
export interface EvalTrialIsolation {
  slotId: string;
  slotEpoch: number;
  capsulePath: string;
  /** Original git-common-dir hash captured before isolation, stored only by the gateway. */
  repoKey?: string;
  /** Separate endpoint for the browser spawned inside the worker seatbelt. */
  browserCdpPort?: number;
  /**
   * The domain's recipe library selection, frozen at the worker's first launch so retained
   * launches keep its arm. Present once frozen; `recipeLibraryPath` is absent when the domain set none.
   */
  recipeLibraryBinding?: { recipeLibraryPath?: string };
  verifiedAt?: string;
  /** Minute-zero leak probe, run before the first worker launch and kept as trial evidence. */
  probe?: { path: string; sha256: string; probedAt: string };
}

/** Why an exposed trial carries no comparison verdict. */
export const EVAL_EXPOSED_TRIAL_REASON =
  'Exposed trial: the operator ran it outside the blind capsule, so it is excluded from scoring.';
