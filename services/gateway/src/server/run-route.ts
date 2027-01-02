// run-route.ts — Gateway RPC dispatch boundary for run/eval/family method families

import {
  type EvalArchivePurgeParams,
  type EvalBenchComparisonGetParams,
  type EvalCoveragePreflightParams,
  type EvalDatasetCaseUpsertParams,
  type EvalDatasetCreateParams,
  type EvalDatasetGetParams,
  type EvalDatasetListParams,
  type EvalDatasetUpdateParams,
  type EvalExperimentCreateParams,
  type EvalSuiteCapGetParams,
  type EvalSuiteCapUpdateParams,
  type EvalTrialDebriefParams,
  type EvalTrialResultGetParams,
  type EvalTrialStartParams,
  type EventFrame,
  Events,
  type EvidenceAttestationApprover,
  type FamilyObservabilityGetParams,
  type FamilyReportGenerateParams,
  type IntelligenceActionsSummaryParams,
  Methods,
  type RunActivateOnSlotParams,
  type RunAdoptParams,
  type RunArchiveParams,
  type RunAutoRecoveryStopParams,
  type RunBulkDeleteParams,
  type RunBundleExportParams,
  type RunBundleImportParams,
  type RunBundleListParams,
  type RunCancelParams,
  type RunCIWatchPokeParams,
  type RunCleanupParams,
  type RunCloseParams,
  type RunContextBundleParams,
  type RunCreateParams,
  type RunDeleteParams,
  type RunEpisodeRecaptureParams,
  type RunForceCompleteParams,
  type RunForSlotParams,
  type RunGetGradeParams,
  type RunGetParams,
  type RunGradeExternalRecordParams,
  type RunGradeParams,
  type RunInteractiveDevResolveParams,
  type RunInterviewRecordParams,
  type RunLinkedTicketsSetParams,
  type RunListParams,
  type RunPauseParams,
  type RunProbeWorkerSignalParams,
  type RunProposeImprovementParams,
  type RunRecipeRunsForRunParams,
  type RunRecipeRunsForSlotParams,
  type RunRecoveryProposalParams,
  type RunRefreshMirrorParams,
  type RunRefreshPublishedEvidenceParams,
  type RunRefreshPublishPackageParams,
  type RunRefreshReviewGateParams,
  type RunRehydratePrNumberParams,
  type RunReplayStepParams,
  type RunRereviewLatestHeadParams,
  type RunResolveDecisionParams,
  type RunResumeParams,
  type RunReviewParams,
  type RunSessionCommandParams,
  type RunTagsSetParams,
  type SlotRunHistoryParams,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { readEvalBenchComparison } from '../evals/bench-comparison.js';
import { readEvalBench } from '../evals/bench-store.js';
import { evalCoveragePreflight } from '../evals/native-coverage.js';
import { liveCaller } from '../evals/trial-admission.js';
import {
  evalExperimentCreate,
  evalSuiteCapGet,
  evalSuiteCapUpdate,
  evalTrialResultGet,
  evalTrialStart,
} from '../methods/eval.js';
import { evalTrialDebrief } from '../methods/eval/trial-debrief.js';
import { evalArchivePurge } from '../methods/eval-archive.js';
import {
  evalDatasetCaseUpsert,
  evalDatasetCreate,
  evalDatasetGet,
  evalDatasetList,
  evalDatasetUpdate,
} from '../methods/eval-datasets.js';
import { familyObservabilityGet, familyReportGenerate } from '../methods/family-observability.js';
import { intelligenceActionsSummary } from '../methods/intelligence.js';
import { operatorSnapshot, runContextBundle, runRecoveryProposal } from '../methods/operator.js';
import {
  runCreate,
  runInteractiveDevResolve,
  runProbeWorkerSignal,
  runRehydratePrNumber,
  runResolveDecision,
} from '../methods/run.js';
import {
  runArchive,
  runBackfillSummaries,
  type RunBackfillSummariesParams,
  runCleanup,
  runGetGrade,
  runGrade,
  runListTags,
  runSetLinkedTickets,
  runSetTags,
} from '../methods/run/admin.js';
import { runAdopt } from '../methods/run/adopt.js';
import { runAdoptPublishedPr } from '../methods/run/adopt-published-pr.js';
import { runSearchArtifacts } from '../methods/run/artifact-search-rpc.js';
import { runAttestBeforeAttempt } from '../methods/run/before-attestations.js';
import { runOverrideClaim } from '../methods/run/claim-overrides.js';
import { runReviewVisualClaim } from '../methods/run/claim-reviews.js';
import {
  runForSlot,
  runGet,
  runList,
  runRecipeRunsForRun,
  runRecipeRunsForSlot,
} from '../methods/run/context.js';
import { runBulkDelete, runDelete } from '../methods/run/delete.js';
import {
  runActivateOnSlot,
  runAutoRecoveryStop,
  runCIWatchPoke,
  runRefreshMirror,
  runRefreshPublishPackage,
  runRefreshReviewGate,
} from '../methods/run/engine-ops.js';
import { runExtendReviewBudget } from '../methods/run/extend-review-budget.js';
import { runClose } from '../methods/run/lead-close.js';
import { runReview } from '../methods/run/lead-review.js';
import {
  runCancel,
  runForceComplete,
  runPause,
  runResume,
} from '../methods/run/lifecycle-control.js';
import { runProposeImprovement } from '../methods/run/propose-improvement.js';
import { runReplayStep } from '../methods/run/replay-step.js';
import { runRereviewLatestHead } from '../methods/run/rereview.js';
import { runSessionCommand } from '../methods/run/session-command.js';
import { runSlotHistory } from '../methods/run/slot-history.js';
import {
  runEpisodeRecapture,
  runGradeExternalRecord,
  runInterviewRecord,
} from '../methods/run/traces.js';
import {
  runBundleExport,
  runBundleImport,
  runBundleList,
  runBundleRetain,
} from '../methods/run-bundle.js';
import { refreshPublishedEvidence } from '../run-completion/published-evidence-refresh.js';

export interface RouteRunMethodContext {
  authorizeReviewBudgetExtension?: () => import('@farmslot/protocol').Principal;
  /** The authenticated caller of a trace record method, named as its `recordedBy`. */
  authorizeTraceRecord?: (method: string) => import('@farmslot/protocol').Principal;
  authorizeSourceSelections?: () => void;
  /** Caller-only emitter retained in the routing context; shared run mutations use broadcast. */
  emit: (event: string, payload: unknown) => void;
  broadcast: (frame: EventFrame) => void;
  /** Whether the caller's connection is still open; a long wait for it stops once it is not. */
  callerConnected: () => boolean;
  authorizeEvidenceAttestation?: (action?: string) => EvidenceAttestationApprover;
  authorizePublicationAdoption?: () => import('@farmslot/protocol').PublicationAdopter;
  authorizeVisualClaimReview?: import('../methods/run/claim-reviews.js').VisualClaimReviewDependencies['authorizeVisualClaimReview'];
  /** ADR-080 Part A: Verified native session origin from `withRunSessionAttribution`. */
  verifiedRunOrigin?: import('@farmslot/protocol').RunOrigin;
}

export type RouteRunMethodResult = { handled: true; value: unknown } | { handled: false };

async function handled(value: unknown): Promise<RouteRunMethodResult> {
  return { handled: true, value: await value };
}

async function routeEvalMethod(
  method: string,
  p: unknown,
  emit: (event: string, payload: unknown) => void,
  callerConnected: RouteRunMethodContext['callerConnected'],
): Promise<RouteRunMethodResult> {
  switch (method) {
    case Methods.EVAL_EXPERIMENT_CREATE:
      return handled(evalExperimentCreate(p as EvalExperimentCreateParams));
    case Methods.EVAL_TRIAL_START:
      return handled(evalTrialStart(p as EvalTrialStartParams, emit, liveCaller(callerConnected)));
    case Methods.EVAL_BENCH_COMPARISON_GET:
      return handled(readEvalBenchComparison(p as EvalBenchComparisonGetParams));
    case Methods.EVAL_COVERAGE_PREFLIGHT:
      return handled(evalCoveragePreflight(p as EvalCoveragePreflightParams));
    case Methods.EVAL_BENCH_GET:
      return handled(readEvalBench());
    case Methods.EVAL_TRIAL_DEBRIEF:
      return handled(evalTrialDebrief(p as EvalTrialDebriefParams));
    case Methods.EVAL_TRIAL_RESULT_GET:
      return handled(evalTrialResultGet(p as EvalTrialResultGetParams));
    case Methods.EVAL_SUITE_CAP_GET:
      return handled(evalSuiteCapGet(p as EvalSuiteCapGetParams));
    case Methods.EVAL_SUITE_CAP_UPDATE:
      return handled(evalSuiteCapUpdate(p as EvalSuiteCapUpdateParams));
    case Methods.EVAL_DATASET_CREATE:
      return handled(evalDatasetCreate(p as EvalDatasetCreateParams));
    case Methods.EVAL_DATASET_UPDATE:
      return handled(evalDatasetUpdate(p as EvalDatasetUpdateParams));
    case Methods.EVAL_DATASET_GET:
      return handled(evalDatasetGet(p as EvalDatasetGetParams));
    case Methods.EVAL_DATASET_LIST:
      return handled(evalDatasetList(p as EvalDatasetListParams | undefined));
    case Methods.EVAL_DATASET_CASE_UPSERT:
      return handled(evalDatasetCaseUpsert(p as EvalDatasetCaseUpsertParams));
    case Methods.EVAL_ARCHIVE_PURGE:
      return handled(evalArchivePurge(p as EvalArchivePurgeParams | undefined));
    default:
      return { handled: false };
  }
}

export async function routeRunMethod(
  method: string,
  p: unknown,
  context: RouteRunMethodContext,
): Promise<RouteRunMethodResult> {
  const { broadcast, callerConnected } = context;
  // Run mutations change shared state. The RPC response goes to the caller,
  // but lifecycle updates must also reach other tabs and connected clients.
  const emit = (event: string, payload: unknown) => {
    broadcast({ type: 'event', event, payload });
  };

  switch (method) {
    case Methods.RUN_EXTEND_REVIEW_BUDGET:
      return handled(
        runExtendReviewBudget(p as import('@farmslot/protocol').RunExtendReviewBudgetParams, emit, {
          authorize: context.authorizeReviewBudgetExtension,
        }),
      );
    case Methods.RUN_ADOPT_PUBLISHED_PR:
      return handled(
        runAdoptPublishedPr(p as import('@farmslot/protocol').RunAdoptPublishedPrParams, emit, {
          authorizeEvidenceAttestation: context.authorizeEvidenceAttestation,
          authorizePublicationAdoption: context.authorizePublicationAdoption,
        }),
      );
    case Methods.RUN_REVIEW_VISUAL_CLAIM:
      return handled(
        runReviewVisualClaim(p as import('@farmslot/protocol').RunReviewVisualClaimParams, emit, {
          authorizeVisualClaimReview: context.authorizeVisualClaimReview,
        }),
      );
    case Methods.RUN_OVERRIDE_CLAIM:
      return handled(
        runOverrideClaim(p as import('@farmslot/protocol').RunOverrideClaimParams, emit, {
          authorizeEvidenceAttestation: context.authorizeEvidenceAttestation,
        }),
      );
    case Methods.RUN_ATTEST_BEFORE_ATTEMPT:
      return handled(
        runAttestBeforeAttempt(
          p as import('@farmslot/protocol').RunAttestBeforeAttemptParams,
          emit,
          { authorizeEvidenceAttestation: context.authorizeEvidenceAttestation },
        ),
      );
    // Runs
    case Methods.RUN_CREATE:
    case Methods.RUN_CREATE_NATIVE: {
      const runParams = p as RunCreateParams & {
        backlogItemId?: unknown;
        workGraphId?: unknown;
        workNodeId?: unknown;
        launchPlanId?: unknown;
        launchCandidateId?: unknown;
        launchGroupId?: unknown;
        launchSlotPolicy?: unknown;
      };
      if (
        runParams.backlogItemId !== undefined ||
        runParams.workGraphId !== undefined ||
        runParams.workNodeId !== undefined ||
        runParams.launchPlanId !== undefined ||
        runParams.launchCandidateId !== undefined ||
        runParams.launchGroupId !== undefined ||
        runParams.launchSlotPolicy !== undefined
      ) {
        throw new Error(
          'run.create cannot accept backlog/work-graph launch metadata; use backlog.enqueue or workGraph.schedulerTick',
        );
      }
      const selectsSources =
        Array.isArray(runParams.sourceSelections) && runParams.sourceSelections.length > 0;
      if (selectsSources) {
        if (!context.authorizeSourceSelections)
          throw new GatewayMethodError(
            'AUTH_REQUIRED',
            'Source selections require authenticated routing',
          );
        context.authorizeSourceSelections();
      }
      const options = {
        reviewDelegation: 'live' as const,
        origin: context.verifiedRunOrigin,
        ...(selectsSources ? { beforeCreate: context.authorizeSourceSelections } : {}),
      };
      if (method === Methods.RUN_CREATE_NATIVE) {
        if (runParams.transport !== undefined && runParams.transport !== 'native')
          throw new Error('run.createNative requires native transport');
        return handled(runCreate({ ...runParams, transport: 'native' }, emit, options));
      }
      return handled(runCreate(runParams, emit, options));
    }
    case Methods.RUN_BUNDLE_EXPORT:
      return handled(runBundleExport(p as RunBundleExportParams));
    case Methods.RUN_BUNDLE_IMPORT:
      return handled(runBundleImport(p as RunBundleImportParams));
    case Methods.RUN_BUNDLE_RETAIN:
      return handled(runBundleRetain(p as import('@farmslot/protocol').RunBundleRetainParams));
    case Methods.RUN_BUNDLE_LIST:
      return handled(runBundleList(p as RunBundleListParams));
    case Methods.RUN_SEARCH_ARTIFACTS:
      return handled(runSearchArtifacts(p as import('@farmslot/protocol').RunArtifactSearchParams));
    case Methods.RUN_GET:
      return handled(runGet(p as RunGetParams));
    case Methods.RUN_CONTEXT_BUNDLE:
      return handled(runContextBundle(p as RunContextBundleParams));
    case Methods.RUN_RECOVERY_PROPOSAL:
      return handled(runRecoveryProposal(p as RunRecoveryProposalParams));
    case Methods.RUN_LIST:
      return handled(runList(p as RunListParams));
    case Methods.RUN_SLOT_HISTORY:
      return handled(runSlotHistory(p as SlotRunHistoryParams));
    case Methods.RUN_CANCEL:
      // No emitter: the transition broadcasts globally itself (ADR-053), so every
      // cancel entry point reaches every client identically.
      return handled(runCancel(p as RunCancelParams));
    case Methods.RUN_FORCE_COMPLETE:
      return handled(runForceComplete(p as RunForceCompleteParams, emit));
    case Methods.RUN_PAUSE:
      return handled(runPause(p as RunPauseParams, emit));
    case Methods.RUN_RESUME:
      return handled(runResume(p as RunResumeParams, emit));
    case Methods.RUN_ADOPT:
      return handled(runAdopt(p as RunAdoptParams, emit));
    case Methods.RUN_FOR_SLOT:
      return handled(runForSlot(p as RunForSlotParams));
    case Methods.RUN_RECIPE_RUNS_FOR_SLOT:
      return handled(runRecipeRunsForSlot(p as RunRecipeRunsForSlotParams));
    case Methods.RUN_RECIPE_RUNS_FOR_RUN:
      return handled(runRecipeRunsForRun(p as RunRecipeRunsForRunParams));
    case Methods.RUN_PROBE_WORKER_SIGNAL:
      return handled(runProbeWorkerSignal(p as RunProbeWorkerSignalParams));
    case Methods.RUN_SESSION_COMMAND:
      return handled(runSessionCommand(p as RunSessionCommandParams));
    case Methods.RUN_RESOLVE_DECISION: {
      const params = p as RunResolveDecisionParams;
      // Forward all per-request emits as broadcasts so RUN_UPDATED, the inner
      // RUN_DECISION_RESOLVED, and any chained-run events (RUN_CREATED /
      // RUN_UPDATED for a chain spawn) reach every connected client. Without
      // this, family-observability and slot-card tabs in other windows derive
      // stale `state.runs` and continue showing the resolved card until some
      // unrelated update arrives. Mirrors DECISION_RESOLVE.
      const result = await runResolveDecision(params, emit, {
        authorizeEvidenceAttestation: context.authorizeEvidenceAttestation,
      });
      // DECISION_RESOLVED is the inbox-side event surface; runResolveDecision
      // only emits RUN_DECISION_RESOLVED, so we still need this explicit
      // broadcast for clients subscribed to the file-based shape.
      broadcast({
        type: 'event',
        event: Events.DECISION_RESOLVED,
        payload: { id: params.decisionId },
      });
      return handled(result);
    }
    case Methods.RUN_REPLAY_STEP:
      return handled(runReplayStep(p as RunReplayStepParams, emit));
    case Methods.RUN_ACTIVATE_ON_SLOT:
      return handled(runActivateOnSlot(p as RunActivateOnSlotParams, emit));
    case Methods.RUN_AUTO_RECOVERY_STOP:
      return handled(runAutoRecoveryStop(p as RunAutoRecoveryStopParams, emit));
    case Methods.RUN_CI_WATCH_POKE:
      return handled(runCIWatchPoke(p as RunCIWatchPokeParams));
    case Methods.RUN_REFRESH_REVIEW_GATE:
      return handled(runRefreshReviewGate(p as RunRefreshReviewGateParams, emit));
    case Methods.RUN_REREVIEW_LATEST_HEAD:
      return handled(runRereviewLatestHead(p as RunRereviewLatestHeadParams));
    case Methods.RUN_REFRESH_PUBLISH_PACKAGE:
      return handled(
        runRefreshPublishPackage(p as RunRefreshPublishPackageParams, emit, {
          callerConnected: context.callerConnected,
        }),
      );
    case Methods.RUN_REFRESH_PUBLISHED_EVIDENCE:
      return handled(refreshPublishedEvidence(p as RunRefreshPublishedEvidenceParams, emit));
    case Methods.RUN_REFRESH_MIRROR:
      return handled(runRefreshMirror(p as RunRefreshMirrorParams, emit));
    case Methods.RUN_REHYDRATE_PR_NUMBER:
      return handled(runRehydratePrNumber(p as RunRehydratePrNumberParams, emit));
    case Methods.RUN_INTERACTIVE_DEV_RESOLVE:
      return handled(runInteractiveDevResolve(p as RunInteractiveDevResolveParams, emit));
    case Methods.RUN_REVIEW:
      return handled(runReview(p as RunReviewParams));
    case Methods.RUN_CLOSE:
      return handled(runClose(p as RunCloseParams, emit));
    case Methods.RUN_GRADE:
      return handled(runGrade(p as RunGradeParams, emit));
    case Methods.RUN_GRADE_EXTERNAL_RECORD: {
      if (!context.authorizeTraceRecord)
        throw new GatewayMethodError(
          'AUTH_REQUIRED',
          'Recording a grade requires an authenticated caller',
        );
      return handled(
        runGradeExternalRecord(
          p as RunGradeExternalRecordParams,
          context.authorizeTraceRecord(method),
        ),
      );
    }
    case Methods.RUN_INTERVIEW_RECORD:
      return handled(runInterviewRecord(p as RunInterviewRecordParams));
    case Methods.RUN_EPISODE_RECAPTURE:
      return handled(runEpisodeRecapture(p as RunEpisodeRecaptureParams));
    case Methods.RUN_GET_GRADE:
      return handled(runGetGrade(p as RunGetGradeParams));
    case Methods.RUN_PROPOSE_IMPROVEMENT:
      return handled(runProposeImprovement(p as RunProposeImprovementParams, emit));
    case Methods.RUN_DELETE:
      return handled(runDelete(p as RunDeleteParams, emit));
    case Methods.RUN_ARCHIVE:
      return handled(runArchive(p as RunArchiveParams, emit));
    case Methods.RUN_BULK_DELETE:
      return handled(runBulkDelete(p as RunBulkDeleteParams, emit));
    case Methods.RUN_CLEANUP:
      return handled(runCleanup(p as RunCleanupParams));
    case Methods.RUN_LINKED_TICKETS_SET:
      return handled(runSetLinkedTickets(p as RunLinkedTicketsSetParams, emit));
    case Methods.RUN_TAGS_SET:
      return handled(runSetTags(p as RunTagsSetParams, emit));
    case Methods.RUN_TAGS_LIST:
      return handled(runListTags());
    case Methods.RUN_BACKFILL_SUMMARIES:
      return handled(runBackfillSummaries(p as RunBackfillSummariesParams, emit));
    case Methods.FAMILY_OBSERVABILITY_GET:
      return handled(familyObservabilityGet(p as FamilyObservabilityGetParams));
    case Methods.INTELLIGENCE_ACTIONS_SUMMARY:
      return handled(intelligenceActionsSummary(p as IntelligenceActionsSummaryParams));
    case Methods.FAMILY_REPORT_GENERATE:
      return handled(familyReportGenerate(p as FamilyReportGenerateParams));

    case Methods.OPERATOR_SNAPSHOT:
      return { handled: true, value: operatorSnapshot() };

    default:
      return routeEvalMethod(method, p, emit, callerConnected);
  }
}
