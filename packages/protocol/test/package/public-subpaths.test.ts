import { strict as assert } from 'node:assert';

import type { AgentContext } from '../../src/contracts/agents.js';
import type { ChatSession } from '../../src/contracts/chat.js';
import type { TemplatePreview } from '../../src/contracts/config.js';
import type {
  EvalExperimentManifest,
  ResultPackageManifest as ContractsIndexResultPackageManifest,
  ResultPackageManifest as DomainResultPackageManifest,
} from '../../src/contracts/evals.js';
import {
  type FamilyObservabilityArtifact,
  type FamilyObservabilitySnapshot,
  isFamilyDiffProvenance,
  type RunFamilyReadinessSummary,
} from '../../src/contracts/family.js';
import {
  hasLiveRecipeEvidence,
  LIVE_RECIPE_EVIDENCE_FILES,
  type LiveRecipeContext,
  type RecipeRunArtifactGroup,
} from '../../src/contracts/recipes.js';
import type { ResourceDefinition } from '../../src/contracts/resources.js';
import {
  isReviewValidationDepth,
  type ReviewGatePayload,
  type ReviewStatus,
} from '../../src/contracts/reviews.js';
import {
  type EvidenceManifestEntry,
  FLOW_STEPS,
  isTerminalRunStatus,
  type Run,
  type RunMeta,
} from '../../src/contracts/runs.js';
import type {
  SlotActionSummary,
  SlotRunHistoryEntry,
  SlotStatus,
} from '../../src/contracts/slots.js';
import { ChatMethods } from '../../src/rpc/chat.js';
import { ConfigMethods } from '../../src/rpc/config.js';
import { DispatchMethods } from '../../src/rpc/dispatch.js';
import {
  type EvalExperimentCreateParams as DomainEvalExperimentCreateParams,
  EvalMethods,
} from '../../src/rpc/eval.js';
import { FleetMethods } from '../../src/rpc/fleet.js';
import { Methods } from '../../src/rpc/index.js';
import {
  type EvalExperimentCreateParams as RpcIndexEvalExperimentCreateParams,
  Methods as DomainIndexMethods,
} from '../../src/rpc/index.js';
import { MachinePauseMethods } from '../../src/rpc/machine-pause.js';
import { ResourceMethods } from '../../src/rpc/resources.js';
import { type RunContextBundleParams, RunMethods } from '../../src/rpc/run.js';
import {
  type SlotFixtureRefreshParams,
  SlotMethods,
  type SlotRunHistoryParams,
} from '../../src/rpc/slot.js';

const runMethodName: typeof Methods.RUN_CREATE = RunMethods.create;
const dispatchMethodName: typeof Methods.DISPATCH_PREVIEW = DispatchMethods.preview;
const fleetMethodName: typeof Methods.FLEET_STATUS = FleetMethods.status;

assert.equal(DomainIndexMethods.RUN_CREATE, Methods.RUN_CREATE);
assert.equal(runMethodName, Methods.RUN_CREATE);
assert.equal(dispatchMethodName, Methods.DISPATCH_PREVIEW);
assert.equal(fleetMethodName, Methods.FLEET_STATUS);
assert.ok(FLOW_STEPS['fix-bug'].includes('grade'));
assert.equal(isTerminalRunStatus('done'), true);

const packageRuns = await import('@farmslot/protocol/contracts/runs');
const packageRunMethods = await import('@farmslot/protocol/rpc/run');
const packageRecipeTypes = await import('@farmslot/protocol/contracts/recipes');
const packageNativeResults = await import('@farmslot/protocol/recipe/pipeline-visual-judgments');
const packageReviewTypes = await import('@farmslot/protocol/contracts/reviews');
const packageFamilyTypes = await import('@farmslot/protocol/contracts/family');
const packageSlotTypes = await import('@farmslot/protocol/contracts/slots');
const packageSlotMethods = await import('@farmslot/protocol/rpc/slot');
const packageRootTypes = await import('@farmslot/protocol/contracts');
const packageRootMethods = await import('@farmslot/protocol/rpc');
const packageMachinePauseMethods = await import('@farmslot/protocol/rpc/machine-pause');

assert.ok(packageRuns.FLOW_STEPS['fix-bug'].includes('grade'));
assert.equal(packageRunMethods.RunMethods.create, Methods.RUN_CREATE);
assert.equal(packageRecipeTypes.LIVE_RECIPE_EVIDENCE_FILES.has('summary.json'), true);
assert.equal(typeof packageNativeResults.nativeStructuredResult, 'function');
assert.equal(packageNativeResults.isNativeResultSchema('pipeline-visual-judgments-v1'), true);
assert.equal(packageReviewTypes.isReviewValidationDepth('full-live'), true);
assert.equal(
  packageFamilyTypes.isFamilyDiffProvenance({
    additions: 2,
    available: true,
    deletions: 1,
    files: 1,
    kind: 'contribution',
    source: 'artifact',
  }),
  true,
);
assert.equal(typeof packageSlotTypes, 'object');
assert.equal(packageSlotMethods.SlotMethods.check, Methods.SLOT_CHECK);
assert.ok(packageRootTypes.FLOW_STEPS['fix-bug'].includes('grade'));
assert.equal(packageRootMethods.Methods.RUN_CREATE, Methods.RUN_CREATE);
assert.equal(packageMachinePauseMethods.MachinePauseMethods.preview, Methods.MACHINE_PAUSE_PREVIEW);
assert.equal(LIVE_RECIPE_EVIDENCE_FILES.has('summary.json'), true);
assert.equal(
  hasLiveRecipeEvidence({
    artifactManifest: null,
    qualityReport: null,
    recipeJson: null,
    recipeQualityArtifact: null,
    workerLearnings: null,
  }),
  false,
);
assert.equal(isReviewValidationDepth('full-live'), true);
assert.equal(
  isFamilyDiffProvenance({
    additions: 2,
    available: true,
    deletions: 1,
    files: 1,
    kind: 'contribution',
    source: 'artifact',
  }),
  true,
);

for (const [name, actual, expected] of [
  [
    'ChatMethods',
    ChatMethods,
    {
      operatorSnapshot: Methods.OPERATOR_SNAPSHOT,
      archive: Methods.CHAT_ARCHIVE,
      clear: Methods.CHAT_CLEAR,
      newSession: Methods.CHAT_NEW,
      sessions: Methods.CHAT_SESSIONS,
      sessionCreate: Methods.CHAT_SESSION_CREATE,
      sessionDelete: Methods.CHAT_SESSION_DELETE,
      sessionsBulkDelete: Methods.CHAT_SESSIONS_BULK_DELETE,
      sessionPin: Methods.CHAT_SESSION_PIN,
      screenEvidence: Methods.CHAT_SCREEN_EVIDENCE,
      observerEvidence: Methods.CHAT_OBSERVER_EVIDENCE,
      saveMemory: Methods.CHAT_SAVE_MEMORY,
      confirmAction: Methods.CHAT_CONFIRM_ACTION,
      listActions: Methods.CHAT_LIST_ACTIONS,
      context: Methods.CHAT_CONTEXT,
      sessionContext: Methods.CHAT_SESSION_CONTEXT,
    },
  ],
  [
    'ConfigMethods',
    ConfigMethods,
    {
      pools: Methods.CONFIG_POOLS,
      pool: Methods.CONFIG_POOL,
      projects: Methods.CONFIG_PROJECTS,
      githubAccounts: Methods.CONFIG_GITHUB_ACCOUNTS,
      project: Methods.CONFIG_PROJECT,
      poolRaw: Methods.CONFIG_POOL_RAW,
      templates: Methods.CONFIG_TEMPLATES,
      templatePreview: Methods.CONFIG_TEMPLATE_PREVIEW,
      templateOptions: Methods.CONFIG_TEMPLATE_OPTIONS,
      slotUpdate: Methods.CONFIG_SLOT_UPDATE,
      poolUpdate: Methods.CONFIG_POOL_UPDATE,
      externalFilesGet: Methods.CONFIG_EXTERNAL_FILES_GET,
      externalFilesSet: Methods.CONFIG_EXTERNAL_FILES_SET,
      sessionTransportGet: Methods.CONFIG_SESSION_TRANSPORT_GET,
      sessionTransportSet: Methods.CONFIG_SESSION_TRANSPORT_SET,
      projectAutoRecoveryUpdate: Methods.CONFIG_PROJECT_AUTO_RECOVERY_UPDATE,
      projectBacklogUpdate: Methods.CONFIG_PROJECT_BACKLOG_UPDATE,
    },
  ],
  [
    'DispatchMethods',
    DispatchMethods,
    {
      preview: Methods.DISPATCH_PREVIEW,
      pressureAdmissionGet: Methods.DISPATCH_PRESSURE_ADMISSION_GET,
      pressureAdmissionSetEnabled: Methods.DISPATCH_PRESSURE_ADMISSION_SET_ENABLED,
      matchProject: Methods.DISPATCH_MATCH_PROJECT,
      candidates: Methods.DISPATCH_CANDIDATES,
      queueAdd: Methods.DISPATCH_QUEUE_ADD,
      queueList: Methods.DISPATCH_QUEUE_LIST,
      queueRemove: Methods.DISPATCH_QUEUE_REMOVE,
      queueRemoveOrphan: Methods.DISPATCH_QUEUE_REMOVE_ORPHAN,
      queueUpdate: Methods.DISPATCH_QUEUE_UPDATE,
      queueReorder: Methods.DISPATCH_QUEUE_REORDER,
    },
  ],
  [
    'EvalMethods',
    EvalMethods,
    {
      benchGet: Methods.EVAL_BENCH_GET,
      coveragePreflight: Methods.EVAL_COVERAGE_PREFLIGHT,
      benchComparisonGet: Methods.EVAL_BENCH_COMPARISON_GET,
      experimentCreate: Methods.EVAL_EXPERIMENT_CREATE,
      trialStart: Methods.EVAL_TRIAL_START,
      trialDebrief: Methods.EVAL_TRIAL_DEBRIEF,
      trialResultGet: Methods.EVAL_TRIAL_RESULT_GET,
      suiteCapGet: Methods.EVAL_SUITE_CAP_GET,
      suiteCapUpdate: Methods.EVAL_SUITE_CAP_UPDATE,
    },
  ],
  [
    'FleetMethods',
    FleetMethods,
    {
      status: Methods.FLEET_STATUS,
      refresh: Methods.FLEET_REFRESH,
      refreshSlots: Methods.FLEET_REFRESH_SLOTS,
      refreshSlotsCancel: Methods.FLEET_REFRESH_SLOTS_CANCEL,
      prSummary: Methods.FLEET_PR_SUMMARY,
      worktreesPrune: Methods.FLEET_WORKTREES_PRUNE,
    },
  ],
  [
    'MachinePauseMethods',
    MachinePauseMethods,
    {
      preview: Methods.MACHINE_PAUSE_PREVIEW,
      execute: Methods.MACHINE_PAUSE_EXECUTE,
      status: Methods.MACHINE_PAUSE_STATUS,
      restore: Methods.MACHINE_PAUSE_RESTORE,
    },
  ],
  [
    'ResourceMethods',
    ResourceMethods,
    {
      list: Methods.RESOURCE_LIST,
      control: Methods.RESOURCE_CONTROL,
      health: Methods.RESOURCE_HEALTH,
      cleanup: Methods.RESOURCE_CLEANUP,
      watchSetEnabled: Methods.RESOURCE_WATCH_SET_ENABLED,
      pressureSnapshot: Methods.RESOURCE_PRESSURE_SNAPSHOT,
      pressureHistory: Methods.RESOURCE_PRESSURE_HISTORY,
      deviceInventory: Methods.RESOURCE_DEVICE_INVENTORY,
      streamSubscribe: Methods.STREAM_SUBSCRIBE,
      streamUnsubscribe: Methods.STREAM_UNSUBSCRIBE,
      streamSnapshot: Methods.STREAM_SNAPSHOT,
      streamRequestIdr: Methods.STREAM_REQUEST_IDR,
      screenSubscribe: Methods.SCREEN_SUBSCRIBE,
      screenUnsubscribe: Methods.SCREEN_UNSUBSCRIBE,
      screenRequestIdr: Methods.SCREEN_REQUEST_IDR,
      screenThumbnail: Methods.SCREEN_THUMBNAIL,
    },
  ],
  [
    'RunMethods',
    RunMethods,
    {
      create: Methods.RUN_CREATE,
      createNative: Methods.RUN_CREATE_NATIVE,
      get: Methods.RUN_GET,
      searchArtifacts: Methods.RUN_SEARCH_ARTIFACTS,
      list: Methods.RUN_LIST,
      slotHistory: Methods.RUN_SLOT_HISTORY,
      contextBundle: Methods.RUN_CONTEXT_BUNDLE,
      recoveryProposal: Methods.RUN_RECOVERY_PROPOSAL,
      cancel: Methods.RUN_CANCEL,
      forceComplete: Methods.RUN_FORCE_COMPLETE,
      pause: Methods.RUN_PAUSE,
      resume: Methods.RUN_RESUME,
      adopt: Methods.RUN_ADOPT,
      replayStep: Methods.RUN_REPLAY_STEP,
      activateOnSlot: Methods.RUN_ACTIVATE_ON_SLOT,
      autoRecoveryStop: Methods.RUN_AUTO_RECOVERY_STOP,
      ciWatchPoke: Methods.RUN_CI_WATCH_POKE,
      refreshReviewGate: Methods.RUN_REFRESH_REVIEW_GATE,
      refreshPublishPackage: Methods.RUN_REFRESH_PUBLISH_PACKAGE,
      extendReviewBudget: Methods.RUN_EXTEND_REVIEW_BUDGET,
      refreshPublishedEvidence: Methods.RUN_REFRESH_PUBLISHED_EVIDENCE,
      refreshMirror: Methods.RUN_REFRESH_MIRROR,
      rehydratePrNumber: Methods.RUN_REHYDRATE_PR_NUMBER,
      adoptPublishedPr: Methods.RUN_ADOPT_PUBLISHED_PR,
      interactiveDevResolve: Methods.RUN_INTERACTIVE_DEV_RESOLVE,
      review: Methods.RUN_REVIEW,
      close: Methods.RUN_CLOSE,
      forSlot: Methods.RUN_FOR_SLOT,
      probeWorkerSignal: Methods.RUN_PROBE_WORKER_SIGNAL,
      sessionCommand: Methods.RUN_SESSION_COMMAND,
      resolveDecision: Methods.RUN_RESOLVE_DECISION,
      overrideClaim: Methods.RUN_OVERRIDE_CLAIM,
      attestBeforeAttempt: Methods.RUN_ATTEST_BEFORE_ATTEMPT,
      reviewVisualClaim: Methods.RUN_REVIEW_VISUAL_CLAIM,
      grade: Methods.RUN_GRADE,
      getGrade: Methods.RUN_GET_GRADE,
      proposeImprovement: Methods.RUN_PROPOSE_IMPROVEMENT,
      delete: Methods.RUN_DELETE,
      archive: Methods.RUN_ARCHIVE,
      bulkDelete: Methods.RUN_BULK_DELETE,
      cleanup: Methods.RUN_CLEANUP,
      setTags: Methods.RUN_TAGS_SET,
      setLinkedTickets: Methods.RUN_LINKED_TICKETS_SET,
      listTags: Methods.RUN_TAGS_LIST,
      backfillSummaries: Methods.RUN_BACKFILL_SUMMARIES,
      recipeRunsForSlot: Methods.RUN_RECIPE_RUNS_FOR_SLOT,
      recipeRunsForRun: Methods.RUN_RECIPE_RUNS_FOR_RUN,
      recordExternalGrade: Methods.RUN_GRADE_EXTERNAL_RECORD,
      recordInterview: Methods.RUN_INTERVIEW_RECORD,
      recaptureEpisodes: Methods.RUN_EPISODE_RECAPTURE,
    },
  ],
  [
    'SlotMethods',
    SlotMethods,
    {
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
    },
  ],
] as const) {
  assert.deepEqual(actual, expected, `${name} must mirror Methods constants`);
}

const _typeSmoke: {
  run?: Run;
  runMeta?: RunMeta;
  slot?: SlotStatus;
  chat?: ChatSession;
  agent?: AgentContext;
  config?: TemplatePreview;
  eval?: EvalExperimentManifest;
  evalCreate?: DomainEvalExperimentCreateParams;
  legacyEvalCreate?: RpcIndexEvalExperimentCreateParams;
  resultPackage?: DomainResultPackageManifest;
  legacyResultPackage?: ContractsIndexResultPackageManifest;
  family?: FamilyObservabilitySnapshot;
  familyArtifact?: FamilyObservabilityArtifact;
  recipe?: EvidenceManifestEntry;
  liveRecipe?: LiveRecipeContext;
  recipeGroup?: RecipeRunArtifactGroup;
  resource?: ResourceDefinition;
  review?: ReviewStatus;
  reviewGate?: ReviewGatePayload;
  familyReadiness?: RunFamilyReadinessSummary;
  slotHistory?: SlotRunHistoryEntry;
  slotAction?: SlotActionSummary;
  runContext?: RunContextBundleParams;
  fixtureRefresh?: SlotFixtureRefreshParams;
  slotHistoryParams?: SlotRunHistoryParams;
} = {};
assert.equal(typeof _typeSmoke, 'object');
