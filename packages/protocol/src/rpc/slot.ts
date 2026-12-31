import type {
  ExecResult,
  ParkedRunCommits,
  RuntimeCapabilityTarget,
  SlotActionPlacement,
  SlotParkedCommits,
  SlotParkedWorkSummary,
  SlotRecoveryRefusal,
  SlotStatus,
  SlotWorkspaceIdentity,
} from '../contracts/index.js';
import type { RecipeValidationResult } from '../recipe/index.js';

import { Methods } from './registry.js';

export const SlotMethods = {
  check: Methods.SLOT_CHECK,
  prepare: Methods.SLOT_PREPARE,
  release: Methods.SLOT_RELEASE,
  claimManual: Methods.SLOT_CLAIM_MANUAL,
  releaseManual: Methods.SLOT_RELEASE_MANUAL,
  parked: Methods.SLOT_PARKED,
  recycle: Methods.SLOT_RECYCLE,
  refresh: Methods.SLOT_REFRESH,
  cleanup: Methods.SLOT_CLEANUP,
  fixtureRefresh: Methods.SLOT_FIXTURE_REFRESH,
  runHistory: Methods.RUN_SLOT_HISTORY,
  forSlot: Methods.RUN_FOR_SLOT,
  recipeRunsForSlot: Methods.RUN_RECIPE_RUNS_FOR_SLOT,
  recipeRerun: Methods.RECIPE_RERUN,
  recipeCancel: Methods.RECIPE_CANCEL,
  recipeCommand: Methods.RECIPE_COMMAND,
  recipeProjectHookCommand: Methods.RECIPE_PROJECT_HOOK_COMMAND,
  recipeProjectHookRun: Methods.RECIPE_PROJECT_HOOK_RUN,
  actionList: Methods.SLOT_ACTION_LIST,
  actionRun: Methods.SLOT_ACTION_RUN,
  prepareStatus: Methods.SLOT_PREPARE_STATUS,
  monitor: Methods.SLOT_MONITOR,
  show: Methods.SLOT_SHOW,
  softRefresh: Methods.SLOT_SOFT_REFRESH,
  reopen: Methods.SLOT_REOPEN,
  autoRefresh: Methods.SLOT_AUTO_REFRESH,
  captureScreenshot: Methods.SLOT_CAPTURE_SCREENSHOT,
} as const;

export type SlotParkedParams =
  | { action: 'list'; slotId: string }
  | { action: 'restore'; slotId: string; ref: string };

export interface LegacyParkedWork {
  ref: string;
  headSha: string;
  reason: string;
}

export type SlotParkedResult =
  | {
      action: 'list';
      receipts: ParkedRunCommits[];
      legacy: LegacyParkedWork[];
      summary: SlotParkedWorkSummary;
    }
  | { action: 'restore'; ref: string; branch: string; headSha: string };

/** One structured prepare sub-step (ADR-037) — phase, profile resolution, or
 * fallback reason. Mirrors the `slot.prepare.step` event payload. */
export interface PrepareStepRecord {
  name: string;
  detail: string;
}

export interface SlotPrepareStatusParams {
  slotId: string;
}

/** Snapshot of an in-flight gateway-mediated prepare, used to re-attach the UI
 * after a reload: `requestId` rebinds the live `slot.prepare.*` stream and
 * `steps` restores the history emitted before the reload. */
export interface SlotPrepareStatusResult {
  preparing: boolean;
  requestId?: string;
  steps: PrepareStepRecord[];
}

// Slot RPC also exposes slot-facing run helpers so callers can import one slot
// RPC contract module.
export type {
  SlotFixtureRefreshParams,
  SlotFixtureRefreshResult,
  SlotRunHistoryParams,
  SlotRunHistoryResult,
} from './run.js';

export interface SlotCheckParams {
  slotId: string;
  /** Explicitly allow health hooks to run on an owned slot. Authorization is unchanged. */
  force?: boolean;
}

export type MergeMainStrategy = 'merge' | 'rebase';

export interface SlotPrepareParams {
  slotId: string;
  branch?: string;
  mergeMain?: boolean;
  /** Overrides project merge_main_strategy for this prepare (ADR-042). */
  mergeMainStrategy?: MergeMainStrategy;
  forceNewBranch?: boolean;
  /** The flow this prepare serves. Unset or blank with `runId`/`bindRunId`: the run's flow type. */
  flowType?: string;
  /** App to select. Unset or blank with `runId`/`bindRunId`: the run's app. */
  app?: string;
  /**
   * Named domain overlay — forwarded to fixture sync as the `DOMAIN` compose variable. Unset or
   * blank with `runId`/`bindRunId`: the run's domain.
   */
  domain?: string;
  /**
   * Optional per-run local Skills source override (path or `{ path?, ref? }`) for eval/comparison
   * isolation. Inherited from the live run when omitted and validated fail-closed.
   */
  skillsSourceOverride?:
    | string
    | import('../contracts/execution-templates.js').SkillsSourceOverride;
  /** Optional local Skills git ref shorthand (validated with `skillsSourceOverride`). */
  skillsRef?: string;
  /**
   * Named prepare profile from the project's prepare.profiles (ADR-037).
   * Unset → prepare.default → implicit full. Unknown names fail the prepare.
   */
  prepareProfile?: string;
  /**
   * Project-scoped key/value pairs. Exported to the preflight hook as
   * `FARMSLOT_VAR_<UPPERCASE_KEY>` env vars. Framework does not interpret them —
   * projects define their own allowed keys/values.
   */
  vars?: Record<string, string>;
  /**
   * Optional run id of the run this prepare belongs to. It labels the tmux prepare windows, so an
   * attached operator can correlate the prepare-<label> window in the slot session with the
   * run-detail page; when omitted, a timestamp keeps window names unique across concurrent
   * prepares. A live run it names also supplies `flowType`, `domain` and `app` where they are
   * unset, and must belong to the slot's project.
   */
  runId?: string;
  /**
   * Operator-driven warm switch: when set, the slot's `current_run_id` is bound
   * to this run after a successful prepare, so resume / recipe-replay target it.
   * Pure association — no pipeline re-drive, unlike run.activateOnSlot. By
   * default the bind only applies to a free or self-owned slot; pass `rebind`
   * to take over a slot currently bound to a different (non-working) run. Like `runId`, a live run
   * it names supplies the prepare's flow, domain and app, and must belong to the slot's project.
   */
  bindRunId?: string;
  /**
   * Allow `bindRunId` to take over a slot currently bound to a different run
   * (operator picked this run from the slot-side loader). A slot with a live
   * worker (`agent === 'working'`) is never re-bound, even with this set.
   */
  rebind?: boolean;
  /**
   * When true, do not walk the project's prepare-profile fallback chain if
   * preconditions fail — fail fast with the check reason. Operator-initiated
   * flows (load-run, switch-branch) pass this so `attach` stays attach.
   */
  strictProfile?: boolean;
  /**
   * Skip all prepare phases and only bind `bindRunId` + sync recipe workflows.
   * Use when the slot is already on the target branch (load-run fast path).
   */
  bindOnly?: boolean;
  /**
   * Pre-allocated progress id. Gateway emits `script.output` / `script.complete`
   * keyed to this id (same contract as slot.refresh / slot.release).
   */
  requestId?: string;
}

export interface SlotPrepareResult {
  prepared: boolean;
  requestId: string;
  profile?: {
    selected: string;
    requested?: string;
    fallbacks: Array<{ from: string; to: string; reason: string }>;
  };
  startRef?: {
    resolvedSha: string;
    resolvedAt: string;
  };
  lockfilesRewritten?: string[];
  keptBranches?: string[];
  /** The new run's temp/ clear-out, when prepare ran for a run. */
  tempScrub?: import('../recipes/step-io.js').TempScrubReceipt;
}

export interface SlotReleaseParams {
  slotId: string;
  /**
   * Owner binding: when set, the release proceeds only while this run still
   * holds the slot's claim. Prevents a teardown initiated for one run from
   * destroying a rival run's fresh claim (previously the owner was sampled
   * after several awaits, so a claim landing first became the "expected"
   * owner and was torn down).
   */
  expectedRunId?: string;
  keepWarm?: boolean;
  keepWork?: boolean;
  forceReset?: boolean;
  killTmux?: boolean;
  /**
   * Skip killing tmux role windows and runner processes. Used when the run-engine
   * holds the slot through a human gate and defers agent teardown to finalize.
   */
  preserveAgents?: boolean;
  /**
   * Detach active run ownership for explicit operator release. Internal run-engine
   * warm releases keep this false so finalize/CI steps can still read the slot.
   */
  detachRuns?: boolean;
  /**
   * Optional client-scoped progress id. Slot action UIs pre-allocate this so
   * release/recycle progress can render through the same script.output /
   * script.complete stream as other long-running slot actions.
   */
  requestId?: string;
}

/** A release that did not run says why, so a caller never sees a bare refusal. */
export interface SlotReleaseResult {
  released: boolean;
  reason?: string;
}

export interface SlotRecycleParams {
  slotId: string;
  forceReset?: boolean;
  /** Optional client-scoped progress id forwarded to the underlying slot.release call. */
  requestId?: string;
}

export interface SlotRefreshParams {
  slotId: string;
  /** Opt-in, fenced release + idle reset + fixture verification. */
  release?: boolean;
  /** With release:true, inspect an unowned pending recovery when no client identity is available. */
  recover?: boolean;
  expectedWorkspace?: SlotWorkspaceIdentity;
  /** safe (default) aborts on dirty tree or stale branch; force hard-resets through dirt. */
  mode?: 'safe' | 'force';
  /**
   * Pre-allocated request id. When provided, the gateway emits
   * script.output / script.complete keyed to this id and echoes it back in
   * the response. Letting the UI generate it client-side closes the race
   * where streaming events arrive before the UI knows which id to filter on.
   */
  requestId?: string;
}

export interface SlotRefreshResult {
  requestId: string;
  refreshed: boolean;
  /** When refreshed=false, why we aborted. */
  reason?: SlotRecoveryRefusal;
  detail?: string;
  branch: string;
  /** True when origin/<branch> moved past the slot's prior HEAD. */
  advanced: boolean;
  /** Unpushed commits the release parked before resetting, including a failed attempt's. */
  parked?: SlotParkedCommits[];
}
export interface SlotCleanupParams {
  slotId: string;
  reason: 'lifecycle-transition' | 'manual' | 'orphan-sweep';
}

export interface SlotCleanupResult {
  ok: true;
  cleaned: string[]; // resource IDs whose shutdown hooks fired
  skipped: string[]; // resource IDs that did not run (no hook, already stopped, etc.)
  skippedReason?: Record<string, string>; // resourceId -> reason
  notStopped?: string[]; // skipped resource IDs that may still be running
  storageDeleted?: string[]; // stale worker-side task/runtime cache directories removed
  storageSkippedReason?: Record<string, string>; // path/key -> reason
}
export interface SlotCheckResult {
  slot: SlotStatus;
  checks: Array<{ name: string; status: 'pass' | 'fail'; detail: string }>;
}

export interface ScriptActionResult {
  requestId: string;
  artifactRoot?: string;
  // Output streams via events
}

// ─── Slot helper verbs (ports of monitor/show/soft-refresh/reopen/auto-refresh scripts) ───

export interface SlotMonitorParams {
  slotId: string;
}

/** Composed worker-progress report: TASK status + branch + agent/tmux state + token usage. */
export interface SlotMonitorResult {
  report: string;
}

export interface SlotShowParams {
  slotId: string;
  /** Pre-allocated progress id for the emulator-toggle output stream. */
  requestId?: string;
}

export interface SlotSoftRefreshParams {
  slotId: string;
  requestId?: string;
}

export interface SlotReopenParams {
  slotId: string;
  requestId?: string;
  /** Overrides mirroring the retired reopen helper's flags; each takes
   * priority over the slot/project-derived default. */
  repo?: string;
  runtimeDir?: string;
  cdpPort?: string;
  watcherPort?: string;
}

/** Result of a streamed slot side-effect verb (show/soft-refresh/reopen). */
export interface SlotCommandResult extends ExecResult {
  requestId: string;
}

export interface SlotAutoRefreshParams {
  slotId: string;
  action?: 'start' | 'stop';
}

export interface SlotAutoRefreshResult {
  action: 'start' | 'stop';
  /** tmux session name driving the auto-refresh monitor. */
  session: string;
}

export interface RecipeRerunParams {
  runId: string;
  slotId: string;
  recipeArtifactPath?: string;
  recipeRunId?: string;
  /**
   * Optional family/ancestor run id whose `recipe.json` and recipe libraries should
   * be staged onto the slot when the target run has no local recipe yet (0 LLM).
   */
  sourceRunId?: string;
  playbackSlowMs?: number;
  recordVideo?: boolean;
  /**
   * Re-target this rerun at another device or platform (ADR-054 item 3). The
   * Gateway rewrites the matching device requirement in the run's stored proof
   * plan, releases the lease held on the previous device, and reacquires with
   * these parameters before the rerun touches the slot. Omit to use the slot's
   * configured device.
   */
  target?: RuntimeCapabilityTarget;
}

export interface RecipeCancelParams {
  slotId: string;
  requestId: string;
}

export interface RecipeCommandParams {
  runId: string;
  slotId: string;
  recipeArtifactPath?: string;
  recipeRunId?: string;
  playbackSlowMs?: number;
  recordVideo?: boolean;
}

export interface RecipeCommandResult {
  command: string;
  artifactRoot: string;
  recipePath: string;
}

export interface RecipeCancelResult {
  cancelled: boolean;
  reason?: string;
}

export type RecipeProjectHookName = 'recipe_action_manifest' | 'recipe_doctor' | 'recipe_run';

export interface RecipeProjectHookCommandParams {
  project: string;
  slotId: string;
  hook: RecipeProjectHookName;
  recipePath?: string;
  artifactsDir?: string;
}

export interface RecipeProjectHookCommandResult {
  hook: RecipeProjectHookName;
  command: string;
}

export interface RecipeProjectHookRunParams extends RecipeProjectHookCommandParams {
  timeoutMs?: number;
}

export interface RecipeProjectHookValidationCheck {
  id: string;
  status: 'pass' | 'fail';
  message: string;
}

export interface RecipeProjectHookValidationResult {
  status: 'pass' | 'fail';
  checks: RecipeProjectHookValidationCheck[];
  recipe?: RecipeValidationResult;
}

export interface RecipeProjectHookRunResult {
  hook: RecipeProjectHookName;
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  validation: RecipeProjectHookValidationResult;
  conformance?: import('../contracts/recipe-conformance.js').RecipeConformanceReport;
}

export interface SlotActionListParams {
  slotId: string;
  placement?: SlotActionPlacement;
}

export interface SlotActionListResult {
  actions: import('../contracts/index.js').SlotActionSummary[];
}

export interface SlotActionRunParams {
  slotId: string;
  actionId: string;
}

export interface SlotActionRunResult {
  ok: boolean;
  detail?: string;
  command?: string;
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  refresh?: import('../contracts/index.js').SlotActionRefreshTarget[];
}

export type SlotScreenshotSource = 'android' | 'ios' | 'cdp';

export interface SlotCaptureScreenshotParams {
  slotId: string;
  /** Optional resource id disambiguator (e.g. 'android-device', 'android-emu', 'ios-sim', 'browser'). */
  resourceId?: string;
  /** Optional maximum pixel dimension (0 = full resolution within transport frame budget). */
  maxWidth?: number;
}

export type SlotCaptureScreenshotResult =
  | {
      ok: true;
      mimeType: 'image/png' | 'image/jpeg';
      dataBase64: string;
      width?: number;
      height?: number;
      targetLabel: string;
      source: SlotScreenshotSource;
      capturedAt: string;
    }
  | {
      ok: false;
      unavailableReason: string;
      source?: SlotScreenshotSource;
      targetLabel?: string;
    };
