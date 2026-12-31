/** Caller choice for a `dev`/`fix-bug` trial's worker checkout. Proof trials always use the capsule. */
export type EvalTrialIsolationRequest = 'capsule' | 'exposed';

/** Gateway record of a capsule trial's isolated Git and worker boundary. */
export interface EvalTrialIsolation {
  slotId: string;
  slotEpoch: number;
  capsulePath: string;
  /** Original git-common-dir hash captured before isolation, stored only by the gateway. */
  repoKey?: string;
  /** The capsule's own browser endpoint; absent when the worker uses the slot's browser. */
  browserCdpPort?: number;
  /** The project's `recipe.provider.root.env`, which the worker gets with its task's bound root. */
  providerRootEnv?: string;
  /** The worker runs without skills. Decided at isolation, so a running trial keeps its launch. */
  noSkills?: true;
  verifiedAt?: string;
  /** Minute-zero leak probe, run before the first worker launch and kept as trial evidence. */
  probe?: { path: string; sha256: string; probedAt: string };
}

/** The native host that started a trial's worker process. */
export interface EvalTrialNativeHost {
  /** The worker process it describes; a resume starts another, maybe on another host. */
  workerGeneration: string;
  hostRuntimeBuild?: string;
  hostEvalCapsuleVersion?: number;
  /** The host ran an older, eval-compatible runtime and was waiting to refresh. */
  hostUpdatePending: boolean;
}

/** Why an exposed trial carries no comparison verdict. */
export const EVAL_EXPOSED_TRIAL_REASON =
  'Exposed trial: the operator ran it outside the blind capsule, so it is excluded from scoring.';
