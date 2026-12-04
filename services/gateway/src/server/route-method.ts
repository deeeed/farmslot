// route-method.ts — Gateway RPC dispatch boundary for non-run method families
import { WebSocket } from 'ws';

import {
  type AcceptanceEvidenceAnalyzeParams,
  type AcceptanceEvidenceGetParams,
  type AnalyticsQueryParams,
  type AssessmentEvaluationParams,
  type AssessmentFeedbackParams,
  type AssessmentHistoryParams,
  type AssessmentRecordParams,
  type AssessmentReportParams,
  type AssessmentSuggestionAnalyzeParams,
  type AssessmentSuggestionInput,
  type AssessmentTestParams,
  type BacklogArchiveParams,
  type BacklogAutoDispatchTickParams,
  type BacklogCloseShippedParams,
  type BacklogCreateParams,
  type BacklogDeleteParams,
  type BacklogDequeueParams,
  type BacklogEnqueueParams,
  type BacklogListParams,
  type BacklogMarkReadyParams,
  type BacklogReconcileRunParams,
  type BacklogRefinementSessionGetParams,
  type BacklogRefineParams,
  type BacklogSpecGetParams,
  type BacklogUpcomingParams,
  type BacklogUpdateParams,
  type ChatClearParams,
  type ChatConfirmActionParams,
  type ChatHistoryParams,
  type ChatListActionsParams,
  type ChatNewParams,
  type ChatObserverEvidenceParams,
  type ChatSaveMemoryParams,
  type ChatScreenEvidenceParams,
  type ChatSessionContextParams,
  type ChatSessionCreateParams,
  type ChatSessionDeleteParams,
  type ChatSessionPinParams,
  type ChatSessionsBulkDeleteParams,
  type ConfigPoolParams,
  type ConfigPoolUpdateParams,
  type ConfigProjectAutoRecoveryUpdateParams,
  type ConfigProjectBacklogUpdateParams,
  type ConfigProjectParams,
  type ConfigSlotUpdateParams,
  type ConfigTemplateOptionsParams,
  type ConfigTemplatePreviewParams,
  type ConfigTemplatesParams,
  type CopilotArtifactsGetParams,
  type CopilotArtifactsListParams,
  type CopilotArtifactsRegisterParams,
  type CopilotConfigureParams,
  type CopilotFormatInstructionParams,
  type CopilotMemoryAppendParams,
  type CopilotMemorySetParams,
  type CopilotSoulSetParams,
  type CopilotStartParams,
  type CopilotStopParams,
  type CredentialIssueParams,
  type CredentialListParams,
  type CredentialRevokeParams,
  type DecisionAdviceAnalyzeParams,
  type DecisionAdviceGetParams,
  type DecisionResolveParams,
  type DeviceInventoryParams,
  type DiagnosticsRunParams,
  type DispatchCandidatesParams,
  type DispatchMatchProjectParams,
  type DispatchPreviewParams,
  type DispatchQueueAddParams,
  type DispatchQueueRemoveOrphanParams,
  type DispatchQueueRemoveParams,
  type DispatchQueueReorderParams,
  type DispatchQueueUpdateParams,
  type EventFrame,
  Events,
  type FailureTriageAnalyzeParams,
  type FailureTriageFeedbackParams,
  type FailureTriageGetParams,
  type FinetuneExportDPOParams,
  type FinetuneExportSFTParams,
  type FinetuneIndexParams,
  type FleetPrSummaryParams,
  type FleetRefreshSlotsCancelParams,
  type FleetRefreshSlotsParams,
  type FleetStatusParams,
  type FsDeleteParams,
  type FsListParams,
  type FsMkdirParams,
  type FsReadParams,
  type FsRenameParams,
  type FsRevealParams,
  type FsWriteParams,
  type GatewayDoctorParams,
  type GatewayStatusParams,
  type GatewayUpdateParams,
  type GitBranchDiffParams,
  type GitDiffParams,
  type GitDiscardParams,
  type GitFilesParams,
  type GitLogParams,
  type GitShowBatchParams,
  type GitShowParams,
  type GitStageParams,
  type GitStatusParams,
  type GitUnstageParams,
  type ImprovementApplyParams,
  type ImprovementChatParams,
  type LLMAuthAddParams,
  type LLMAuthImportParams,
  type LLMAuthLoginParams,
  type LLMAuthRefreshParams,
  type LLMAuthRemoveParams,
  type LLMAuthTestParams,
  type LLMConfigSetParams,
  type MachinePauseExecuteParams,
  type MachinePausePreviewParams,
  type MachinePauseRestoreParams,
  type MachinePauseStatusParams,
  Methods,
  type NodeHealthAllResult,
  type NodeHealthParams,
  type NodeHealthResult,
  nodeLinkCapabilities,
  type PairingCandidatesParams,
  type PairingCreateParams,
  peerVersionCompatibility,
  type PeerVersionDeclaration,
  type PRAddCommentParams,
  type PRDeleteCommentParams,
  type PREditCommentParams,
  type PRForSlotParams,
  type PrincipalBindNativeOwnerParams,
  type PrincipalCreateParams,
  type PrincipalGrantParams,
  type PrincipalRetireParams,
  type PrincipalReuseRetiredIdParams,
  type PrincipalRevokeRoleParams,
  type PRListParams,
  type ProjectIntegrationMaturityParams,
  PROTOCOL_VERSION,
  type ProviderAccountsSnapshotParams,
  type PRResolveThreadParams,
  type PRReviewCommentsParams,
  type PRStatusParams,
  type PRSubmitReviewParams,
  type RecipeCancelParams,
  type RecipeCommandParams,
  type RecipeProjectHookCommandParams,
  type RecipeProjectHookRunParams,
  type RecipeRerunParams,
  type ResourceCleanupParams,
  type ResourceControlParams,
  type ResourceHealthParams,
  type ResourceListParams,
  type ResourcePressureSnapshotParams,
  type ResourceWatchSetEnabledParams,
  type RoadmapDeleteParams,
  type RoadmapGetParams,
  type RoadmapListParams,
  type RoadmapPromoteParams,
  type RoadmapPromotionDraftGetParams,
  type RoadmapPromotionDraftListParams,
  type RoadmapPromotionDraftSaveParams,
  type RoadmapPromptGetParams,
  type RoadmapRefinementSessionGetParams,
  type RoadmapRefineParams,
  type RoadmapSaveParams,
  type RuntimeCapabilityAcquireParams,
  type RuntimeCapabilityListParams,
  type RuntimeCapabilityReleaseParams,
  type RuntimeCapabilityStatusParams,
  type RuntimeCapabilityStopWarmParams,
  type RuntimePostureApplyParams,
  type RuntimePosturePreviewParams,
  type RuntimePostureStatusParams,
  type SearchQueryParams,
  type SlotActionListParams,
  type SlotActionRunParams,
  type SlotAutoRefreshParams,
  type SlotCaptureScreenshotParams,
  type SlotCheckParams,
  type SlotCleanupParams,
  type SlotFixtureRefreshParams,
  type SlotMonitorParams,
  type SlotPrepareParams,
  type SlotPrepareStatusParams,
  type SlotRecycleParams,
  type SlotRefreshParams,
  type SlotReleaseParams,
  type SlotReopenParams,
  type SlotShowParams,
  type SlotSoftRefreshParams,
  type StreamSubscribeParams,
  type StreamUnsubscribeParams,
  type TaskProgressParams,
  type TerminalAttachmentCleanupParams,
  type TerminalAttachmentDeliverParams,
  type TerminalAttachmentUploadParams,
  type TerminalInputParams,
  type TerminalReinitParams,
  type TerminalResizeParams,
  type TerminalScrollParams,
  type TerminalSendParams,
  type TerminalSnapshotParams,
  type TerminalSubscribeParams,
  type TerminalWorkerInputParams,
  type TerminalWorkerResizeParams,
  type TerminalWorkerScrollParams,
  type TerminalWorkerSnapshotParams,
  type TerminalWorkerSubscribeParams,
  type TerminalWorkerUnsubscribeParams,
  type TmuxKillPaneParams,
  type TmuxListParams,
  type TmuxNewWindowParams,
  type TmuxPasteTextParams,
  type TmuxRenameWindowParams,
  type TmuxSelectPaneParams,
  type TmuxSelectWindowParams,
  type TmuxSendKeysParams,
  type TmuxSplitParams,
  type TmuxSynchronizePanesParams,
  type TmuxWorkerCreateSessionParams,
  type TmuxWorkerEndSessionParams,
  type TmuxWorkerListParams,
  type TmuxWorkerRestoreParams,
  type TmuxZoomPaneParams,
  type WorkerSessionHistoryGetParams,
  type WorkerSessionHistorySubscribeParams,
  type WorkerSessionHistoryUnsubscribeParams,
  type WorkGraphActivateParams,
  type WorkGraphAddEdgeParams,
  type WorkGraphAddNodeParams,
  type WorkGraphAttachRunParams,
  type WorkGraphCreateParams,
  type WorkGraphGateResolveParams,
  type WorkGraphGetParams,
  type WorkGraphListRpcParams,
  type WorkGraphPauseParams,
  type WorkGraphRemoveEdgeParams,
  type WorkGraphRemoveNodeParams,
  type WorkGraphRetryParams,
  type WorkGraphSchedulerTickParams,
  type WorkGraphUpdateNodeParams,
  type WorkspaceMetroSubscribeParams,
  type WorkspaceMetroUnsubscribeParams,
} from '@farmslot/protocol';
import { entitySyncRead, resourceCollectorQuery } from '@farmslot/protocol/client-cache';
import { isNodeFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { isClientPerformanceReport } from '@farmslot/protocol/performance';

import { restoreTmuxWorker } from '../agents/runtime-recovery.js';
import { restartBranchWatchesForMachine } from '../automation/branch-watcher.js';
// Method handlers
import { GatewayInternalError, GatewayMethodError } from '../core/method-error.js';
import {
  admitNodeConnection,
  type ConnectedNode,
  getAllNodes,
  getNode,
  NODE_ADMISSION_PROBE_MS,
  type NodeProbeVerdict,
  registerNode,
} from '../fleet/machine-registry.js';
import { getAllMachineHealth, getMachineHealth, markMachineOnline } from '../fleet/node-health.js';
import {
  isNodeRequestNotAcceptedError,
  isNodeSocketStopping,
  isNodeTransportUnavailableError,
  sendNodeRequest,
} from '../fleet/node-rpc.js';
import { pairingCandidates, pairingCreate } from '../fleet/pairing.js';
import { gatewayPeerVersions } from '../fleet/peer-versions.js';
import {
  sendWatchInstructions,
  shouldAutoStartResourceWatches,
} from '../fleet/resource-manager.js';
import { slotCleanup } from '../fleet/slot-cleanup.js';
import { fleetStatusIds, fleetStatusVersions } from '../fleet/slot-entities.js';
import { loadFleetStatus, slotEntityBase } from '../fleet/state.js';
import { forgetGitHubAccountsClientInterest } from '../integrations/github-accounts.js';
import {
  machinePauseExecute,
  machinePausePreview,
  machinePauseRestore,
  machinePauseStatus,
} from '../machine-parking/service.js';
import {
  acceptanceEvidenceAnalyze,
  acceptanceEvidenceGet,
} from '../methods/acceptance-evidence.js';
import { analyticsBackfill, analyticsQuery } from '../methods/analytics.js';
import {
  assessmentEvaluate,
  assessmentExport,
  assessmentFeedback,
  assessmentGet,
  assessmentList,
  assessmentStatus,
  assessmentSummary,
  assessmentTest,
} from '../methods/assessment.js';
import {
  assessmentSuggestionAnalyze,
  assessmentSuggestionPreview,
} from '../methods/assessment-suggestion.js';
import {
  backlogArchive,
  backlogAutoDispatchTick,
  backlogCloseShipped,
  backlogCreate,
  backlogDelete,
  backlogDequeue,
  backlogEnqueue,
  backlogList,
  backlogMarkReady,
  backlogReconcileRun,
  backlogRefine,
  backlogRefinementSessionGet,
  backlogSpecGet,
  backlogUpcoming,
  backlogUpdate,
} from '../methods/backlog.js';
import {
  chatArchive,
  chatClear,
  chatConfirmAction,
  chatContext,
  chatListActions,
  chatNew,
  chatObserverEvidence,
  chatSaveMemory,
  chatScreenEvidence,
  chatSessionContext,
  chatSessionCreate,
  chatSessionDelete,
  chatSessionPin,
  chatSessions,
  chatSessionsBulkDelete,
} from '../methods/chat.js';
import { clipList, clipPush } from '../methods/clip.js';
import {
  configGitHubAccounts,
  configPool,
  configPoolRaw,
  configPools,
  configPoolUpdate,
  configProject,
  configProjectAutoRecoveryUpdate,
  configProjectBacklogUpdate,
  configProjects,
  configSlotUpdate,
  configTemplateOptions,
  configTemplatePreview,
  configTemplates,
} from '../methods/config.js';
import { copilotFormatInstruction } from '../methods/copilot.js';
import {
  copilotArtifactsGet,
  copilotArtifactsList,
  copilotArtifactsRegister,
  copilotConfigure,
  copilotMemoryAppend,
  copilotMemoryGet,
  copilotMemorySet,
  copilotSoulGet,
  copilotSoulSet,
  copilotStart,
  copilotStatus,
  copilotStop,
} from '../methods/copilot-runtime.js';
import { decisionAdviceAnalyze, decisionAdviceGet } from '../methods/decision-advice.js';
import { decisionList, decisionResolve } from '../methods/decisions.js';
import { diagnosticsRun } from '../methods/diagnostics.js';
import {
  dispatchCandidates,
  dispatchMatchProject,
  dispatchPreview,
  dispatchQueueAdd,
  dispatchQueueList,
  dispatchQueueRemove,
  dispatchQueueRemoveOrphan,
  dispatchQueueReorder,
  dispatchQueueUpdate,
  getPressureAdmissionControl,
  refreshBranches,
  setPressureAdmissionEnabled,
} from '../methods/dispatch.js';
import {
  failureTriageAnalyze,
  failureTriageFeedback,
  failureTriageGet,
} from '../methods/failure-triage.js';
import {
  fileTransferCancel,
  fileTransferList,
  fileTransferRemoteE2e,
  fileTransferSmoke,
} from '../methods/file-transfer.js';
import {
  fsDelete,
  fsList,
  fsMkdir,
  fsRead,
  fsRename,
  fsReveal,
  fsWrite,
} from '../methods/filesystem.js';
import { finetuneExportDPO, finetuneExportSFT, finetuneIndex } from '../methods/finetune.js';
import {
  fleetRefresh,
  fleetStatus,
  refreshServedWorkspaceObservations,
  refreshStaleFleet,
} from '../methods/fleet.js';
import {
  fleetPrSummary,
  fleetRefreshSlots,
  fleetRefreshSlotsCancel,
} from '../methods/fleet-refresh.js';
import { gatewayDoctor } from '../methods/gateway-doctor.js';
import { forgetGatewayUpdateClientInterest, gatewayStatus } from '../methods/gateway-status.js';
import { gatewayUpdate } from '../methods/gateway-update.js';
import {
  gitBranchDiff,
  gitDiff,
  gitDiscard,
  gitFiles,
  gitLog,
  gitShow,
  gitShowBatch,
  gitStage,
  gitStatus,
  gitUnstage,
} from '../methods/git.js';
import { improvementApply, improvementChat } from '../methods/improvement.js';
import {
  llmAuthAdd,
  llmAuthImport,
  llmAuthList,
  llmAuthLogin,
  llmAuthRefresh,
  llmAuthRemove,
  llmAuthTest,
} from '../methods/llm-auth.js';
import { llmConfigGet, llmConfigSet, llmTiers } from '../methods/llm-config.js';
import { nativeSessionRoute } from '../methods/native-session.js';
import { prList, prMonitor, readPRForSlot, readPRStatus } from '../methods/pr.js';
import { forgetPRDetailClientInterest } from '../methods/pr/detail-observations.js';
import { forgetPRListClientInterest } from '../methods/pr/list-cache.js';
import { prListIds, prListVersions } from '../methods/pr/pr-entity-sync.js';
import {
  prAddComment,
  prDeleteComment,
  prEditComment,
  prResolveThread,
  prReviewComments,
  prSubmitReview,
} from '../methods/pr/review-comments.js';
import { prPushMethod } from '../methods/pr-push.js';
import { prRulesMethod } from '../methods/pr-rules.js';
import { routePRWatchMethod } from '../methods/pr-watch.js';
import {
  credentialIssue,
  credentialList,
  credentialRevoke,
  principalBindNativeOwner,
  principalCreate,
  principalGrant,
  principalList,
  principalRetire,
  principalReuseRetiredId,
  principalRevokeRole,
} from '../methods/principal.js';
import { projectIntegrationStatus } from '../methods/project-integration.js';
import {
  forgetProviderAccountsClientInterest,
  providerAccountsSnapshot,
} from '../methods/provider-accounts.js';
import {
  recipeCancel,
  recipeCommand,
  recipeProjectHookCommand,
  recipeProjectHookRun,
  recipeRerun,
} from '../methods/recipe.js';
import {
  resourceCleanup,
  resourceControl,
  resourceDeviceInventory,
  resourceHealth,
  resourceList,
  resourcePressureHistory,
  resourcePressureSnapshot,
  resourceWatchSetEnabled,
} from '../methods/resource.js';
import {
  roadmapDelete,
  roadmapGet,
  roadmapList,
  roadmapPromote,
  roadmapPromotionDraftGet,
  roadmapPromotionDraftList,
  roadmapPromotionDraftSave,
  roadmapPromptGet,
  roadmapRefine,
  roadmapRefinementSessionGet,
  roadmapSave,
} from '../methods/roadmap.js';
import {
  runnerModelCatalog,
  runnerVisibleModelsGet,
  runnerVisibleModelsSet,
} from '../methods/runner-models.js';
import {
  retryRuntimeCapabilityCleanupOnNode,
  runtimeCapabilityAcquire,
  runtimeCapabilityList,
  runtimeCapabilityRelease,
  runtimeCapabilityStatus,
  runtimeCapabilityStopWarm,
} from '../methods/runtime-capabilities.js';
import {
  runtimePostureApply,
  runtimePosturePreview,
  runtimePostureStatus,
} from '../methods/runtime-posture.js';
import { searchQuery } from '../methods/search.js';
import {
  slotAutoRefresh,
  slotCaptureScreenshot,
  slotCheck,
  slotFixtureRefresh,
  slotMonitor,
  slotOpenEditor,
  slotPrepare,
  slotPrepareStatus,
  slotRecycle,
  slotRefresh,
  slotRelease,
  slotReopen,
  slotShow,
  slotSoftRefresh,
} from '../methods/slot.js';
import { slotParked } from '../methods/slot/parked.js';
import { slotActionList, slotActionRun } from '../methods/slot-actions.js';
import {
  type SourceMutationCaller,
  sourcesPin,
  sourcesStatus,
  sourcesSync,
  sourcesUnpin,
} from '../methods/sources.js';
import { streamSubscribe, streamUnsubscribe } from '../methods/stream-feed.js';
import { taskProgress } from '../methods/task.js';
import {
  resolveTerminalKey,
  terminalInput,
  terminalKey,
  terminalReinit,
  terminalResize,
  terminalScroll,
  terminalSend,
  terminalSnapshot,
  terminalSubscribe,
} from '../methods/terminal.js';
import {
  terminalAttachmentCleanup,
  terminalAttachmentDeliver,
  terminalAttachmentUpload,
} from '../methods/terminal-attachment.js';
import { withTerminalBackpressure } from '../methods/terminal-frame.js';
import {
  terminalWorkerInput,
  terminalWorkerResize,
  terminalWorkerScroll,
  terminalWorkerSnapshot,
  terminalWorkerSubscribe,
  terminalWorkerUnsubscribeKey,
  unsubscribeWorkerTerminalPty,
} from '../methods/terminal-worker.js';
import {
  tmuxKillPane,
  tmuxList,
  tmuxNewWindow,
  tmuxPasteText,
  tmuxRenameWindow,
  tmuxSelectPane,
  tmuxSelectWindow,
  tmuxSendKeys,
  tmuxSplit,
  tmuxSynchronizePanes,
  tmuxZoomPane,
} from '../methods/tmux-control.js';
import { tmuxWorkerCreateSession } from '../methods/tmux-worker-create.js';
import { tmuxWorkerEndSession, tmuxWorkerList } from '../methods/tmux-workers.js';
import {
  workGraphActivate,
  workGraphAddEdge,
  workGraphAddNode,
  workGraphAttachRun,
  workGraphCreate,
  workGraphGateResolve,
  workGraphGet,
  workGraphList,
  workGraphPause,
  workGraphRemoveEdge,
  workGraphRemoveNode,
  workGraphRetry,
  workGraphSchedulerTick,
  workGraphUpdateNode,
} from '../methods/work-graph.js';
import {
  workerSessionHistoryGet,
  workerSessionHistorySubscribe,
  workerSessionHistorySubscriptionKey,
} from '../methods/worker-session-history.js';
import { metroSubscribe, metroUnsubscribe } from '../methods/workspace.js';
import { gatewayPerformance } from '../observability/performance.js';
import { getAllThumbnails, subscribeThumbnails } from '../observability/thumbnail-cache.js';
import { farmslotRoot } from '../projects/repo-root.js';
import { nativeConversations } from '../resources/native-conversations.js';
import { nativeObservations } from '../resources/native-observations.js';
import { upstreamObservers } from '../resources/upstream-observers.js';
import { rememberNativeExecutionNode } from '../runners/native/execution-nodes.js';
import { hasPty, redrawPty, unsubscribePty } from '../runtime/pty-stream.js';
import { withRunSessionUsageContext } from '../runtime/run-session-usage-context.js';
import { resubscribeAgentScreenSessions } from '../runtime/screen-session.js';
import { unsubscribe as unsubscribeTerminalPoll } from '../runtime/tmux-stream.js';
import {
  type GatewayAuthRuntime,
  requireAuthenticatedSession,
  requireNodeSession,
} from '../security/auth.js';
import { authorizeGatewayMethod } from '../security/authorization.js';
import {
  authorizeEvidenceAttestation,
  authorizeVisualClaimReview,
} from '../security/evidence-attestation.js';
import { assertNativeMachineAssignment, nativeNodeDeclaration } from '../security/native-node.js';
import { assertNativeWorkerRpcAccess } from '../security/native-worker-access.js';
import { currentSessionOriginator, runWithSessionOriginator } from '../security/work-originator.js';
import { startWatchingActiveSlots } from '../tasks/watcher.js';

import type { ClientState } from './client-state.js';
import { routeRunMethod } from './run-route.js';
import { createTerminalRedraws } from './terminal-redraw.js';
import {
  adoptWorkerTerminalSubscription,
  removeTerminalSubscriptionForKey,
  terminalKeysForSlot,
  terminalUnsubscribeKeysForRequest,
} from './terminal-subscriptions.js';

const ENABLE_BRANCH_WATCHERS =
  process.env.FARMSLOT_BRANCH_WATCHERS === '1' || process.env.FARMSLOT_BRANCH_WATCHERS === 'true';

async function refreshConnectedNodeBranches(
  machine: string,
  broadcast: (frame: EventFrame) => void,
  nextEventSeq: () => number,
): Promise<void> {
  const fleet = await loadFleetStatus(true);
  const machineSlots = fleet.slots.filter((slot) => slot.machine === machine && slot.enabled);
  let refreshError: unknown;
  try {
    if (machineSlots.length > 0) await refreshBranches(machineSlots);
  } catch (err) {
    refreshError = err;
  }
  const refreshedFleet = await loadFleetStatus(true);
  broadcast({
    type: 'event',
    event: Events.FLEET_UPDATED,
    payload: { fleet: refreshedFleet },
    seq: nextEventSeq(),
  });
  if (refreshError) throw refreshError;
}

/** The admission probe budget; FARMSLOT_NODE_ADMISSION_PROBE_MS overrides the 3 s default. */
function nodeAdmissionProbeMs(): number {
  const configured = Number(process.env.FARMSLOT_NODE_ADMISSION_PROBE_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : NODE_ADMISSION_PROBE_MS;
}

/** How the connected node answers a health check on its own socket (see NodeProbeVerdict). */
async function probeConnectedNode(node: ConnectedNode): Promise<NodeProbeVerdict> {
  try {
    await sendNodeRequest(
      node,
      'health.check',
      {},
      // Longer than the admission budget: a late NODE_SHUTTING_DOWN still marks the node stopping.
      { timeout: nodeAdmissionProbeMs() * 2, requireSameConnection: true },
    );
    return 'answered';
  } catch (error) {
    if (isNodeRequestNotAcceptedError(error)) return 'stopping';
    // A timeout or a closed socket; any other refusal is still a reply from a live node.
    return isNodeTransportUnavailableError(error) ? 'silent' : 'answered';
  }
}

export interface RouteMethodContext {
  state: ClientState;
  emit: (event: string, payload: unknown) => void;
  authRuntime: GatewayAuthRuntime;
  isActiveClient: (state: ClientState) => boolean;
  broadcast: (frame: EventFrame) => void;
  nextEventSeq: () => number;
}

/** Repaints for viewers that joined a running PTY (see createTerminalRedraws). */
const terminalRedraws = createTerminalRedraws<ClientState>((key) => {
  redrawPty(key).catch((error: unknown) => {
    // The live stream continues; this viewer's screen fills in with the next output.
    console.warn(`[terminal] redraw for a joining viewer failed key=${key}: ${String(error)}`);
  });
});

/** Drop pending repaints when a terminal ends or the client disconnects. */
export function forgetTerminalRedraws(state: ClientState, key?: string): void {
  if (key === undefined) terminalRedraws.cancelAll(state);
  else terminalRedraws.cancel(state, key);
}

/** The pr.list scope an entity read names; the same selectors the view accepts. */
function prListEntityScope(view: Record<string, unknown>): string | undefined {
  let scope: unknown;
  try {
    scope = resourceCollectorQuery(Methods.PR_LIST, view).params;
  } catch (error) {
    // The registry's own validation is the answer: the caller sent an invalid selector.
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      error instanceof Error ? error.message : String(error),
    );
  }
  const project = scope && typeof scope === 'object' ? Reflect.get(scope, 'project') : undefined;
  return typeof project === 'string' ? project : undefined;
}

export async function routeMethod(
  method: string,
  params: unknown,
  context: RouteMethodContext,
): Promise<unknown> {
  const { authRuntime, state } = context;
  let actingPrincipal;
  try {
    actingPrincipal = authorizeGatewayMethod(authRuntime, state, method);
  } catch (error) {
    if (error instanceof GatewayMethodError) throw error;
    throw new GatewayInternalError('RPC authorization resolution failed', error);
  }
  // Reserve/commit observer replacement before any asynchronous family dispatch.
  switch (method) {
    case Methods.RESOURCE_OBSERVERS_REPLACE: {
      if (state.clientKind !== 'ui' && state.clientKind !== 'companion')
        throw new GatewayMethodError(
          'AUTH_FORBIDDEN',
          'Collector observers require a viewer connection',
        );
      const ownerId = actingPrincipal.id;
      const ownerGeneration = actingPrincipal.generation ?? 0;
      const clientKind = state.clientKind;
      const replacement = upstreamObservers.prepareReplacement(state, params, {
        isActive: () => context.isActiveClient(state) && state.clientKind === clientKind,
        assertRead: (query) => {
          const current = authorizeGatewayMethod(authRuntime, state, query.method);
          if (current.id !== ownerId || (current.generation ?? 0) !== ownerGeneration)
            throw new GatewayMethodError('AUTH_FORBIDDEN', 'Collector observer owner changed');
        },
        refuse: (error) => {
          const denied =
            error instanceof GatewayMethodError &&
            ['AUTH_REQUIRED', 'AUTH_FORBIDDEN'].includes(error.code);
          if (!denied) console.error('[upstream-observers] Read authorization failed:', error);
          state.ws.close(
            denied ? 1008 : 1011,
            'Collector observation authority requires reconnect',
          );
        },
      });
      const result = replacement.commit();
      if (result.applied) {
        if (upstreamObservers.manages(state, Methods.PR_LIST)) forgetPRListClientInterest(state.id);
        for (const detail of [Methods.PR_STATUS, Methods.PR_FOR_SLOT, Methods.PR_REVIEW_COMMENTS])
          if (upstreamObservers.manages(state, detail))
            forgetPRDetailClientInterest(state.id, detail);
        if (upstreamObservers.manages(state, Methods.GATEWAY_STATUS))
          forgetGatewayUpdateClientInterest(state.id);
        if (upstreamObservers.manages(state, Methods.CONFIG_GITHUB_ACCOUNTS))
          forgetGitHubAccountsClientInterest(state.id);
        if (upstreamObservers.manages(state, Methods.PROVIDER_ACCOUNTS_SNAPSHOT))
          forgetProviderAccountsClientInterest(state.id);
      }
      return result;
    }
  }
  return runWithSessionOriginator(actingPrincipal, async () => {
    if (method === Methods.TERMINAL_INPUT) {
      // Reserve arrival order before the asynchronous native ownership checks.
      await terminalInput((params ?? {}) as TerminalInputParams, async () => {
        const current = authorizeGatewayMethod(authRuntime, state, method);
        if (
          current.id !== actingPrincipal.id ||
          (current.generation ?? 0) !== (actingPrincipal.generation ?? 0)
        )
          throw new GatewayMethodError('AUTH_FORBIDDEN', 'Terminal input authority changed');
        await assertNativeWorkerRpcAccess(method, params);
      });
      return { sent: true };
    }
    await assertNativeWorkerRpcAccess(method, params);
    const runId =
      params && typeof params === 'object' && 'runId' in params && typeof params.runId === 'string'
        ? params.runId
        : undefined;
    return withRunSessionUsageContext(runId, method, () =>
      routeAuthorizedMethod(method, params, context),
    );
  });
}

function sourceRpcCaller(
  runtime: GatewayAuthRuntime,
  state: ClientState,
  method: string,
): SourceMutationCaller {
  const originator = currentSessionOriginator();
  if (originator.kind !== 'principal')
    throw new GatewayMethodError(
      'AUTH_REQUIRED',
      'Source mutations require an authenticated actor',
    );
  return {
    principalId: originator.principalId,
    authorize: () => {
      const current = authorizeGatewayMethod(runtime, state, method);
      if (current.id !== originator.principalId)
        throw new GatewayMethodError('AUTH_FORBIDDEN', 'Source request authority changed');
    },
  };
}

async function routeAuthorizedMethod(
  method: string,
  params: unknown,
  context: RouteMethodContext,
): Promise<unknown> {
  const { authRuntime, broadcast, emit, isActiveClient, nextEventSeq, state } = context;
  // RPC dispatch boundary — params arrive untyped from the wire;
  // each handler receives its typed params via assertion.
  const p: unknown = params ?? {};
  if (
    [Methods.DISPATCH_PREVIEW, Methods.DISPATCH_QUEUE_ADD, Methods.DISPATCH_QUEUE_UPDATE].includes(
      method as typeof Methods.DISPATCH_PREVIEW,
    ) &&
    p &&
    typeof p === 'object' &&
    'sourceSelections' in p &&
    Array.isArray(p.sourceSelections) &&
    p.sourceSelections.length
  )
    sourceRpcCaller(authRuntime, state, Methods.SOURCES_PIN).authorize();
  const attestationSession = {
    ...state,
    ...(state.authentication ? { authentication: { ...state.authentication } } : {}),
  };
  const authorizeInteractiveCommand = () => {
    if (
      !isActiveClient(state) ||
      state.clientKind !== attestationSession.clientKind ||
      JSON.stringify(state.authentication) !== JSON.stringify(attestationSession.authentication)
    )
      throw new GatewayMethodError('AUTH_FORBIDDEN', 'The command connection changed');
    authorizeGatewayMethod(authRuntime, attestationSession, method);
  };
  const runRoute = await routeRunMethod(method, p, {
    authorizeReviewBudgetExtension: () =>
      authorizeGatewayMethod(authRuntime, attestationSession, Methods.RUN_EXTEND_REVIEW_BUDGET),
    authorizeTraceRecord: (traceMethod) =>
      authorizeGatewayMethod(authRuntime, attestationSession, traceMethod),
    broadcast,
    emit,
    callerConnected: () => isActiveClient(state),
    authorizeEvidenceAttestation: (action) =>
      authorizeEvidenceAttestation(authRuntime, attestationSession, action),
    authorizeVisualClaimReview: (kind, policy) =>
      authorizeVisualClaimReview(authRuntime, attestationSession, kind, policy),
    authorizeSourceSelections: () =>
      sourceRpcCaller(authRuntime, state, Methods.SOURCES_PIN).authorize(),
  });
  if (runRoute.handled) return runRoute.value;

  switch (method) {
    case Methods.NATIVE_SESSION_SUBSCRIBE:
      return nativeConversations.subscribe(
        state,
        p,
        () => authorizeGatewayMethod(authRuntime, state, method),
        emit,
      );
    case Methods.NATIVE_SESSION_UNSUBSCRIBE: {
      if (
        !p ||
        typeof p !== 'object' ||
        !('subscriptionId' in p) ||
        typeof p.subscriptionId !== 'string' ||
        Object.keys(p).some((key) => key !== 'subscriptionId')
      )
        throw new GatewayMethodError('INVALID_PARAMS', 'Conversation subscription id required');
      nativeConversations.unsubscribe(state, p.subscriptionId);
      return { ok: true };
    }
    case Methods.NATIVE_SESSION_CREATE:
    case Methods.NATIVE_SESSION_ENSURE:
    case Methods.NATIVE_SESSION_READ:
    case Methods.NATIVE_SESSION_SET_APPROVAL_MODE:
    case Methods.NATIVE_SESSION_RENAME:
    case Methods.NATIVE_SESSION_LIST:
    case Methods.NATIVE_SESSION_ATTACHMENT_UPLOAD:
    case Methods.NATIVE_SESSION_SEND:
    case Methods.NATIVE_SESSION_RESPOND:
    case Methods.NATIVE_SESSION_INTERRUPT:
    case Methods.NATIVE_SESSION_CANCEL:
    case Methods.NATIVE_PROFILE_LIST:
    case Methods.NATIVE_PROFILE_ADD:
    case Methods.NATIVE_PROFILE_STATUS:
    case Methods.NATIVE_PROFILE_REMOVE:
    case Methods.NATIVE_SESSION_CATALOG:
    case Methods.NATIVE_SESSION_WORKSPACE_LIST:
    case Methods.NATIVE_SESSION_WORKSPACE_READ:
    case Methods.NATIVE_SESSION_WORKSPACE_CHANGES:
    case Methods.NATIVE_SESSION_WORKSPACE_DIFF:
    case Methods.NATIVE_SESSION_TURN_DIFF:
    case Methods.NATIVE_SESSION_CLOSE:
      return nativeSessionRoute(
        method,
        p,
        authorizeGatewayMethod(authRuntime, state, method),
        emit,
      );
    // Gateway self-status
    case Methods.GATEWAY_PING:
      return { ok: true, serverTimeMs: Date.now() };
    case Methods.GATEWAY_UPDATE:
      return gatewayUpdate(p as GatewayUpdateParams);
    case Methods.GATEWAY_STATUS:
      return gatewayStatus(p as GatewayStatusParams, {
        legacyClientId: state.id,
        legacyInterest: !upstreamObservers.manages(state, Methods.GATEWAY_STATUS),
      });
    case Methods.GATEWAY_PERFORMANCE_GET:
      return gatewayPerformance.snapshot();
    case Methods.GATEWAY_PERFORMANCE_REPORT:
      if (!isClientPerformanceReport(params))
        throw new GatewayMethodError('INVALID_PARAMS', 'Invalid performance report');
      return gatewayPerformance.mergeReport(
        authorizeGatewayMethod(authRuntime, state, method).id,
        params,
      );
    case Methods.GATEWAY_DOCTOR:
      return gatewayDoctor(p as GatewayDoctorParams, authRuntime);
    case Methods.RUNNER_MODEL_CATALOG:
      return runnerModelCatalog(p, {
        legacyInterest: !upstreamObservers.manages(state, Methods.RUNNER_MODEL_CATALOG),
      });
    case Methods.RUNNER_VISIBLE_MODELS_GET:
      return runnerVisibleModelsGet(p);
    case Methods.RUNNER_VISIBLE_MODELS_SET:
      return runnerVisibleModelsSet(p);
    case Methods.CLIP_PUSH:
      return clipPush(authorizeGatewayMethod(authRuntime, state, method), params);
    case Methods.CLIP_LIST:
      return clipList();

    // Principal and credential management (authorization gate above is admin-only).
    case Methods.PRINCIPAL_CREATE:
      return principalCreate(p as PrincipalCreateParams, authRuntime);
    case Methods.PRINCIPAL_REUSE_RETIRED_ID:
      return principalReuseRetiredId(p as PrincipalReuseRetiredIdParams, authRuntime);
    case Methods.PRINCIPAL_BIND_NATIVE_OWNER:
      return principalBindNativeOwner(p as PrincipalBindNativeOwnerParams, authRuntime);
    case Methods.PRINCIPAL_LIST:
      return principalList(authRuntime);
    case Methods.PRINCIPAL_GRANT:
      return principalGrant(p as PrincipalGrantParams, authRuntime);
    case Methods.PRINCIPAL_REVOKE_ROLE:
      return principalRevokeRole(p as PrincipalRevokeRoleParams, authRuntime);
    case Methods.PRINCIPAL_RETIRE:
      return principalRetire(p as PrincipalRetireParams, authRuntime);
    case Methods.CREDENTIAL_ISSUE:
      return credentialIssue(p as CredentialIssueParams, authRuntime);
    case Methods.CREDENTIAL_LIST:
      return credentialList(p as CredentialListParams, authRuntime);
    case Methods.CREDENTIAL_REVOKE:
      return credentialRevoke(p as CredentialRevokeParams, authRuntime);

    // Fleet
    case Methods.FLEET_STATUS: {
      const read = entitySyncRead(p);
      if (!read.ok) throw new GatewayMethodError('INVALID_PARAMS', `fleet.status ${read.message}`);
      if (read.shape && 'versions' in read.shape) {
        const listing = await fleetStatusVersions();
        refreshServedWorkspaceObservations();
        const served = slotEntityBase();
        if (served) refreshStaleFleet(served);
        return listing;
      }
      if (read.shape) return fleetStatusIds(read.shape.ids);
      return fleetStatus(p as FleetStatusParams, undefined, (fleet) =>
        context.broadcast({
          type: 'event',
          event: Events.FLEET_UPDATED,
          payload: { fleet },
          seq: context.nextEventSeq(),
        }),
      );
    }
    case Methods.FLEET_REFRESH:
      return fleetRefresh();

    // Slot
    case Methods.SLOT_CHECK:
      return slotCheck(p as SlotCheckParams, emit);
    case Methods.SLOT_PREPARE:
      return slotPrepare(p as SlotPrepareParams, emit);
    case Methods.SLOT_RELEASE:
      return slotRelease(p as SlotReleaseParams, emit);
    case Methods.SLOT_PARKED:
      return slotParked(p, emit);
    case Methods.SLOT_RECYCLE:
      return slotRecycle(p as SlotRecycleParams, emit);
    case Methods.SLOT_REFRESH:
      return slotRefresh(p as SlotRefreshParams, emit);
    case Methods.SLOT_FIXTURE_REFRESH:
      return slotFixtureRefresh(p as SlotFixtureRefreshParams, emit);
    case Methods.SLOT_MONITOR:
      return slotMonitor(p as SlotMonitorParams);
    case Methods.SLOT_SHOW:
      return slotShow(p as SlotShowParams, emit);
    case Methods.SLOT_SOFT_REFRESH:
      return slotSoftRefresh(p as SlotSoftRefreshParams, emit);
    case Methods.SLOT_REOPEN:
      return slotReopen(p as SlotReopenParams, emit);
    case Methods.SLOT_AUTO_REFRESH:
      return slotAutoRefresh(p as SlotAutoRefreshParams);
    case Methods.SLOT_CAPTURE_SCREENSHOT:
      return slotCaptureScreenshot(p as SlotCaptureScreenshotParams);
    case Methods.SLOT_CLEANUP:
      return slotCleanup(p as SlotCleanupParams);
    case Methods.SLOT_PREPARE_STATUS:
      return slotPrepareStatus(p as SlotPrepareStatusParams);
    case Methods.FLEET_REFRESH_SLOTS:
      return fleetRefreshSlots(p as FleetRefreshSlotsParams, emit);
    case Methods.FLEET_REFRESH_SLOTS_CANCEL:
      return fleetRefreshSlotsCancel(p as FleetRefreshSlotsCancelParams);
    case Methods.FLEET_PR_SUMMARY:
      return fleetPrSummary(p as FleetPrSummaryParams);
    case Methods.PROVIDER_ACCOUNTS_SNAPSHOT:
      return providerAccountsSnapshot(p as ProviderAccountsSnapshotParams, {
        legacyClientId: state.id,
        legacyInterest: !upstreamObservers.manages(state, Methods.PROVIDER_ACCOUNTS_SNAPSHOT),
      });
    case Methods.SLOT_OPEN_EDITOR:
      return slotOpenEditor(p as { slotId: string; editor: string });
    case Methods.SLOT_ACTION_LIST:
      return slotActionList(p as SlotActionListParams);
    case Methods.SLOT_ACTION_RUN:
      return slotActionRun(p as SlotActionRunParams);

    // Dispatch
    case Methods.DISPATCH_PREVIEW:
      return dispatchPreview(p as DispatchPreviewParams);
    case Methods.DISPATCH_PRESSURE_ADMISSION_GET:
      return getPressureAdmissionControl();
    case Methods.DISPATCH_PRESSURE_ADMISSION_SET_ENABLED:
      return setPressureAdmissionEnabled(
        p as import('@farmslot/protocol').PressureAdmissionSetEnabledParams,
      );
    // dispatch.execute removed from public API — use run.create instead
    // (dispatchExecute is still called internally by run-engine S.DISPATCH)
    case Methods.DISPATCH_MATCH_PROJECT:
      return dispatchMatchProject(p as DispatchMatchProjectParams);
    case Methods.DISPATCH_CANDIDATES:
      return dispatchCandidates(p as DispatchCandidatesParams);
    case Methods.DISPATCH_QUEUE_ADD:
      return dispatchQueueAdd(
        p as DispatchQueueAddParams,
        false,
        (p as DispatchQueueAddParams).sourceSelections?.length
          ? sourceRpcCaller(authRuntime, state, Methods.SOURCES_PIN).authorize
          : undefined,
      );
    case Methods.DISPATCH_QUEUE_LIST:
      return dispatchQueueList();
    case Methods.DISPATCH_QUEUE_REMOVE:
      return dispatchQueueRemove(p as DispatchQueueRemoveParams);
    case Methods.DISPATCH_QUEUE_REMOVE_ORPHAN:
      return dispatchQueueRemoveOrphan(p as DispatchQueueRemoveOrphanParams);
    case Methods.DISPATCH_QUEUE_UPDATE:
      return dispatchQueueUpdate(
        p as DispatchQueueUpdateParams,
        (p as DispatchQueueUpdateParams).sourceSelections?.length
          ? sourceRpcCaller(authRuntime, state, Methods.SOURCES_PIN).authorize
          : undefined,
      );
    case Methods.DISPATCH_QUEUE_REORDER:
      return dispatchQueueReorder(p as DispatchQueueReorderParams);

    // Backlog
    case Methods.BACKLOG_CREATE:
      return backlogCreate(p as BacklogCreateParams);
    case Methods.BACKLOG_LIST:
      return backlogList((p ?? {}) as BacklogListParams);
    case Methods.BACKLOG_UPDATE:
      return backlogUpdate(p as BacklogUpdateParams);
    case Methods.BACKLOG_DELETE:
      return backlogDelete(p as BacklogDeleteParams);
    case Methods.BACKLOG_MARK_READY:
      return backlogMarkReady(p as BacklogMarkReadyParams);
    case Methods.BACKLOG_ARCHIVE:
      return backlogArchive(p as BacklogArchiveParams);
    case Methods.BACKLOG_ENQUEUE:
      return backlogEnqueue(p as BacklogEnqueueParams, (event, payload) => {
        broadcast({ type: 'event', event, payload, seq: nextEventSeq() });
      });
    case Methods.BACKLOG_DEQUEUE:
      return backlogDequeue(p as BacklogDequeueParams);
    case Methods.BACKLOG_AUTO_DISPATCH_TICK:
      return backlogAutoDispatchTick((p ?? {}) as BacklogAutoDispatchTickParams);
    case Methods.BACKLOG_UPCOMING:
      return backlogUpcoming((p ?? {}) as BacklogUpcomingParams);
    case Methods.BACKLOG_SPEC_GET:
      return backlogSpecGet(p as BacklogSpecGetParams);
    case Methods.BACKLOG_RECONCILE_RUN:
      return backlogReconcileRun(p as BacklogReconcileRunParams, (event, payload) => {
        broadcast({ type: 'event', event, payload, seq: nextEventSeq() });
      });
    case Methods.BACKLOG_CLOSE_SHIPPED:
      return backlogCloseShipped(p as BacklogCloseShippedParams, (event, payload) => {
        broadcast({ type: 'event', event, payload, seq: nextEventSeq() });
      });
    case Methods.BACKLOG_REFINE:
      return backlogRefine(p as BacklogRefineParams);
    case Methods.BACKLOG_REFINEMENT_SESSION_GET:
      return backlogRefinementSessionGet(p as BacklogRefinementSessionGetParams);

    // Work Graph
    case Methods.WORK_GRAPH_CREATE:
      return workGraphCreate(p as WorkGraphCreateParams);
    case Methods.WORK_GRAPH_GET:
      return workGraphGet(p as WorkGraphGetParams);
    case Methods.WORK_GRAPH_LIST:
      return workGraphList((p ?? {}) as WorkGraphListRpcParams);
    case Methods.WORK_GRAPH_ADD_NODE:
      return workGraphAddNode(p as WorkGraphAddNodeParams);
    case Methods.WORK_GRAPH_ADD_EDGE:
      return workGraphAddEdge(p as WorkGraphAddEdgeParams);
    case Methods.WORK_GRAPH_REMOVE_NODE:
      return workGraphRemoveNode(p as WorkGraphRemoveNodeParams);
    case Methods.WORK_GRAPH_REMOVE_EDGE:
      return workGraphRemoveEdge(p as WorkGraphRemoveEdgeParams);
    case Methods.WORK_GRAPH_UPDATE_NODE:
      return workGraphUpdateNode(p as WorkGraphUpdateNodeParams);
    case Methods.WORK_GRAPH_ACTIVATE:
      return workGraphActivate(p as WorkGraphActivateParams);
    case Methods.WORK_GRAPH_PAUSE:
      return workGraphPause(p as WorkGraphPauseParams);
    case Methods.WORK_GRAPH_ATTACH_RUN:
      return workGraphAttachRun(p as WorkGraphAttachRunParams);
    case Methods.WORK_GRAPH_RETRY:
      return workGraphRetry(p as WorkGraphRetryParams);
    case Methods.WORK_GRAPH_GATE_RESOLVE:
      return workGraphGateResolve(p as WorkGraphGateResolveParams);
    case Methods.WORK_GRAPH_SCHEDULER_TICK:
      return workGraphSchedulerTick((p ?? {}) as WorkGraphSchedulerTickParams);

    // Roadmap
    case Methods.ROADMAP_LIST:
      return roadmapList((p ?? {}) as RoadmapListParams);
    case Methods.ROADMAP_GET:
      return roadmapGet(p as RoadmapGetParams);
    case Methods.ROADMAP_SAVE:
      return roadmapSave(p as RoadmapSaveParams);
    case Methods.ROADMAP_DELETE:
      return roadmapDelete(p as RoadmapDeleteParams);
    case Methods.ROADMAP_REFINE:
      return roadmapRefine(p as RoadmapRefineParams);
    case Methods.ROADMAP_REFINEMENT_SESSION_GET:
      return roadmapRefinementSessionGet(p as RoadmapRefinementSessionGetParams);
    case Methods.ROADMAP_PROMPT_GET:
      return roadmapPromptGet(p as RoadmapPromptGetParams);
    case Methods.ROADMAP_PROMOTION_DRAFT_LIST:
      return roadmapPromotionDraftList(p as RoadmapPromotionDraftListParams);
    case Methods.ROADMAP_PROMOTION_DRAFT_GET:
      return roadmapPromotionDraftGet(p as RoadmapPromotionDraftGetParams);
    case Methods.ROADMAP_PROMOTION_DRAFT_SAVE:
      return roadmapPromotionDraftSave(p as RoadmapPromotionDraftSaveParams);
    case Methods.ROADMAP_PROMOTE:
      return roadmapPromote(p as RoadmapPromoteParams);

    // Pipeline-ops analytics
    case Methods.ANALYTICS_QUERY:
      return analyticsQuery((p ?? {}) as AnalyticsQueryParams);
    case Methods.ANALYTICS_BACKFILL:
      return analyticsBackfill();

    // Terminal
    case Methods.TERMINAL_SUBSCRIBE: {
      const sub = p as TerminalSubscribeParams;
      const registration = sub.slotId || terminalKey(sub);
      // Capture and bump the subscribe sequence BEFORE any await: rapid role
      // tab switches fire two SUBSCRIBE calls back-to-back, and without this
      // gate the older completer's terminalHandlers.set clobbers the newer
      // registration silently.
      const mySeq = (state.terminalSubscribeSeq.get(registration) ?? 0) + 1;
      state.terminalSubscribeSeq.set(registration, mySeq);
      const key = await resolveTerminalKey(sub);
      // Pre-remove gate: if a newer subscribe already ran during
      // resolveTerminalKey above, we must NOT touch the existing handlers —
      // the newer call has already registered its own and removing them now
      // would leave the client with no active subscription.
      if (state.terminalSubscribeSeq.get(registration) !== mySeq) {
        return { subscribed: false };
      }
      // One browser client should have at most one interactive terminal handler
      // per slot. Role/context tabs use distinct PTY keys, so a resubscribe
      // removes only this client's stale same-slot handlers before attaching the
      // newly selected role.
      const keysToRemove = sub.interactive ? terminalKeysForSlot(state, registration) : [key];
      for (const oldKey of keysToRemove) {
        removeTerminalSubscriptionForKey(state, registration, oldKey);
        terminalRedraws.cancel(state, oldKey);
      }
      const {
        key: subscribedKey,
        handler,
        ptyHandler,
        identity,
        joined,
      } = await terminalSubscribe(sub, withTerminalBackpressure(state.ws, emit));
      // Late-completer check: if a newer subscribe ran during the await above,
      // discard ours. terminalSubscribe already registered the PTY handler in
      // pty-stream and (for poll mode) the poll subscriber; we must release
      // both so the orphaned subscriber does not keep an empty PTY session
      // alive after the newer subscribe finishes against a different key.
      if (state.terminalSubscribeSeq.get(registration) !== mySeq || !isActiveClient(state)) {
        if (ptyHandler) unsubscribePty(subscribedKey, ptyHandler);
        unsubscribeTerminalPoll(subscribedKey, handler);
        // Defensive: terminalSubscribe never wrote to terminalIdentities for
        // this client, but the newer subscribe may have set its own value
        // under the same key — only delete if we are confident it is ours.
        return { subscribed: false };
      }
      state.terminalHandlers.set(subscribedKey, handler);
      if (ptyHandler) {
        state.ptyHandlers.set(subscribedKey, ptyHandler);
      }
      state.terminalIdentities.set(subscribedKey, identity);
      if (joined) terminalRedraws.expect(state, subscribedKey);
      return { subscribed: true };
    }
    case Methods.TERMINAL_UNSUBSCRIBE: {
      const unsub = p as TerminalSubscribeParams;
      const rawKey = terminalKey(unsub);
      let key = rawKey;
      try {
        key = await resolveTerminalKey(unsub);
      } catch (err) {
        // If the run/session is already gone, fall back to raw legacy key so
        // this client's existing handler can still be detached.
        console.warn(
          `[terminal] unsubscribe key resolution failed for ${unsub.slotId}: ${(err as Error).message}`,
        );
      }
      for (const keyToRemove of terminalUnsubscribeKeysForRequest(
        state,
        unsub.slotId,
        key,
        rawKey,
      )) {
        removeTerminalSubscriptionForKey(state, unsub.slotId, keyToRemove);
        terminalRedraws.cancel(state, keyToRemove);
      }
      return { unsubscribed: true };
    }
    case Methods.TERMINAL_SEND: {
      const delivery = await terminalSend(p as TerminalSendParams, emit);
      return { sent: true, ...delivery };
    }
    case Methods.TERMINAL_RESIZE:
      terminalRedraws.afterResize(state, await terminalResize(p as TerminalResizeParams));
      return { resized: true };
    case Methods.TERMINAL_SCROLL:
      return terminalScroll(p as TerminalScrollParams);
    case Methods.TERMINAL_REINIT:
      return terminalReinit(p as TerminalReinitParams);
    case Methods.TERMINAL_SNAPSHOT:
      return terminalSnapshot(p as TerminalSnapshotParams);
    case Methods.TERMINAL_ATTACHMENT_UPLOAD:
      // Explicit re-assertion at the write boundary: staging operator-supplied bytes onto a
      // slot must never depend on an upstream gate staying in place.
      requireAuthenticatedSession(authRuntime, state);
      return terminalAttachmentUpload(p as TerminalAttachmentUploadParams);
    case Methods.TERMINAL_ATTACHMENT_DELIVER:
      requireAuthenticatedSession(authRuntime, state);
      return terminalAttachmentDeliver(p as TerminalAttachmentDeliverParams);
    case Methods.TERMINAL_ATTACHMENT_CLEANUP:
      requireAuthenticatedSession(authRuntime, state);
      return terminalAttachmentCleanup(p as TerminalAttachmentCleanupParams);
    case Methods.TERMINAL_WORKER_SUBSCRIBE: {
      const sub = p as TerminalWorkerSubscribeParams;
      const key = terminalWorkerUnsubscribeKey(sub);
      const registration = `worker:${key}`;
      const mySeq = (state.terminalSubscribeSeq.get(registration) ?? 0) + 1;
      state.terminalSubscribeSeq.set(registration, mySeq);
      terminalRedraws.cancel(state, key);
      const {
        key: ptyKey,
        ptyHandler,
        joined,
        inputDelivery,
      } = await terminalWorkerSubscribe(sub, withTerminalBackpressure(state.ws, emit));
      if (!hasPty(ptyKey, ptyHandler)) throw new Error('Worker terminal closed during attachment');
      const subscribed = adoptWorkerTerminalSubscription(
        state,
        key,
        mySeq,
        ptyHandler,
        isActiveClient(state),
      );
      if (!subscribed) return { subscribed: false };
      state.terminalIdentities.set(ptyKey, { worker: sub.worker, workerSubscriptionSeq: mySeq });
      if (joined) terminalRedraws.expect(state, ptyKey);
      return { subscribed: true, workerSubscriptionSeq: mySeq, inputDelivery };
    }
    case Methods.TERMINAL_WORKER_UNSUBSCRIBE: {
      const key = terminalWorkerUnsubscribeKey(p as TerminalWorkerUnsubscribeParams);
      const registration = `worker:${key}`;
      state.terminalSubscribeSeq.set(
        registration,
        (state.terminalSubscribeSeq.get(registration) ?? 0) + 1,
      );
      const handler = state.workerTerminalHandlers.get(key);
      if (handler) {
        unsubscribeWorkerTerminalPty(key, handler);
        state.workerTerminalHandlers.delete(key);
        state.terminalIdentities.delete(key);
      }
      terminalRedraws.cancel(state, key);
      return { unsubscribed: true };
    }
    case Methods.TERMINAL_WORKER_INPUT:
      await terminalWorkerInput(p as TerminalWorkerInputParams);
      return { sent: true };
    case Methods.TERMINAL_WORKER_RESIZE:
      terminalRedraws.afterResize(
        state,
        await terminalWorkerResize(p as TerminalWorkerResizeParams),
      );
      return { resized: true };
    case Methods.TERMINAL_WORKER_SCROLL:
      return terminalWorkerScroll(p as TerminalWorkerScrollParams);
    case Methods.TERMINAL_WORKER_SNAPSHOT:
      return terminalWorkerSnapshot(p as TerminalWorkerSnapshotParams);
    case Methods.WORKER_SESSION_HISTORY_GET:
      return workerSessionHistoryGet(p as WorkerSessionHistoryGetParams);
    case Methods.WORKER_SESSION_HISTORY_SUBSCRIBE: {
      const sub = p as WorkerSessionHistorySubscribeParams;
      const key = workerSessionHistorySubscriptionKey(sub);
      const mySeq = (state.workerSessionHistorySubscribeSeq.get(key) ?? 0) + 1;
      state.workerSessionHistorySubscribeSeq.set(key, mySeq);
      state.workerSessionHistoryHandlers.get(key)?.();
      state.workerSessionHistoryHandlers.delete(key);
      const original = authorizeGatewayMethod(authRuntime, state, method);
      let close: (() => void) | undefined;
      let denied = false;
      const current = () => {
        const reader = authorizeGatewayMethod(authRuntime, state, method);
        if (reader.id !== original.id || (reader.generation ?? 0) !== (original.generation ?? 0))
          throw new GatewayMethodError('AUTH_FORBIDDEN', 'Legacy history reader changed');
      };
      const { result, unsubscribe } = await workerSessionHistorySubscribe(sub, (event, payload) => {
        try {
          current();
        } catch {
          denied = true;
          close?.();
          return;
        }
        if (isActiveClient(state)) emit(event, payload);
      });
      close = unsubscribe;
      try {
        current();
      } catch (error) {
        unsubscribe();
        throw error;
      }
      if (denied) {
        unsubscribe();
        throw new GatewayMethodError('AUTH_FORBIDDEN', 'Legacy history reader changed');
      }
      if (state.workerSessionHistorySubscribeSeq.get(key) === mySeq && isActiveClient(state)) {
        state.workerSessionHistoryHandlers.set(key, unsubscribe);
      } else {
        unsubscribe();
        return { ...result, subscribed: false };
      }
      return result;
    }
    case Methods.WORKER_SESSION_HISTORY_UNSUBSCRIBE: {
      const key = workerSessionHistorySubscriptionKey(p as WorkerSessionHistoryUnsubscribeParams);
      state.workerSessionHistorySubscribeSeq.set(
        key,
        (state.workerSessionHistorySubscribeSeq.get(key) ?? 0) + 1,
      );
      state.workerSessionHistoryHandlers.get(key)?.();
      state.workerSessionHistoryHandlers.delete(key);
      return { unsubscribed: true };
    }

    // PR
    case Methods.PR_PUSH_REGISTER:
    case Methods.PR_PUSH_UNREGISTER:
    case Methods.PR_PUSH_LIST:
    case Methods.PR_PUSH_ACKNOWLEDGE:
      return prPushMethod(method, p);
    case Methods.PR_RULES_LIST:
    case Methods.PR_RULE_PROJECT_IMPORT:
    case Methods.PR_TEAM_SAVE:
    case Methods.PR_RULE_SAVE:
    case Methods.PR_RULE_PREVIEW:
    case Methods.PR_RULE_SET_ENABLED:
    case Methods.PR_RULE_SCAN:
    case Methods.PR_RULE_ACTION_ACKNOWLEDGE:
    case Methods.PR_REVIEW_ACCEPT:
    case Methods.PR_REVIEW_DEFER:
    case Methods.PR_REVIEW_PUBLISH:
    case Methods.PR_REVIEW_REQUEST:
    case Methods.PR_REVIEW_REQUEST_GET:
    case Methods.PR_REVIEW_REQUEST_CANCEL:
      return prRulesMethod(method, p);
    case Methods.PR_WATCH_LIST:
    case Methods.PR_WATCH_GET:
    case Methods.PR_WATCH_SUBSCRIBE:
    case Methods.PR_WATCH_CONFIGURE:
    case Methods.PR_WATCH_LIFECYCLE:
    case Methods.PR_WATCH_ACKNOWLEDGE:
    case Methods.PR_WATCH_REFRESH:
    case Methods.PR_WATCH_REPAIR:
    case Methods.PR_WATCH_PROJECT_POLICY_SET:
      return (await routePRWatchMethod(method, p)).value;
    case Methods.PR_STATUS:
      return readPRStatus(p as PRStatusParams, {
        legacyClientId: state.id,
        legacyInterest: !upstreamObservers.manages(state, Methods.PR_STATUS),
      });
    case Methods.PR_LIST: {
      const interest = {
        legacyClientId: state.id,
        legacyInterest: !upstreamObservers.manages(state, Methods.PR_LIST),
      };
      const read = entitySyncRead(p);
      if (!read.ok) throw new GatewayMethodError('INVALID_PARAMS', `pr.list ${read.message}`);
      if (!read.shape) return prList(p as PRListParams, undefined, interest);
      const project = prListEntityScope(read.view);
      return 'versions' in read.shape
        ? prListVersions(project, interest)
        : prListIds(project, read.shape.ids, interest);
    }
    case Methods.PR_MONITOR:
      return prMonitor(p as PRStatusParams | undefined, emit);
    case Methods.PR_REVIEW_COMMENTS:
      return prReviewComments(p as PRReviewCommentsParams, {
        legacyClientId: state.id,
        legacyInterest: !upstreamObservers.manages(state, Methods.PR_REVIEW_COMMENTS),
      });
    case Methods.PR_ADD_COMMENT:
      return prAddComment(p as PRAddCommentParams);
    case Methods.PR_EDIT_COMMENT:
      return prEditComment(p as PREditCommentParams);
    case Methods.PR_DELETE_COMMENT:
      return prDeleteComment(p as PRDeleteCommentParams);
    case Methods.PR_SUBMIT_REVIEW:
      return prSubmitReview(p as PRSubmitReviewParams);
    case Methods.PR_RESOLVE_THREAD:
      return prResolveThread(p as PRResolveThreadParams);
    case Methods.PR_FOR_SLOT:
      return readPRForSlot(p as PRForSlotParams, {
        legacyClientId: state.id,
        legacyInterest: !upstreamObservers.manages(state, Methods.PR_FOR_SLOT),
      });

    // Advisory acceptance-evidence assessment
    case Methods.ACCEPTANCE_EVIDENCE_GET:
      return acceptanceEvidenceGet(p as AcceptanceEvidenceGetParams);
    case Methods.ACCEPTANCE_EVIDENCE_ANALYZE:
      return acceptanceEvidenceAnalyze(p as AcceptanceEvidenceAnalyzeParams);

    // Decisions
    case Methods.DECISION_LIST:
      return decisionList();
    case Methods.DECISION_ADVICE_GET:
      return decisionAdviceGet(p as DecisionAdviceGetParams);
    case Methods.DECISION_ADVICE_ANALYZE:
      return decisionAdviceAnalyze(p as DecisionAdviceAnalyzeParams);
    case Methods.DECISION_RESOLVE: {
      // Forward all per-request emits as broadcasts so RUN_DECISION_RESOLVED
      // and RUN_UPDATED reach every connected client (family page, slot card,
      // inbox), not just the requesting socket. Mirrors RUN_RESOLVE_DECISION.
      const broadcastEmit = (event: string, payload: unknown) => {
        broadcast({ type: 'event', event, payload });
      };
      const dr = await decisionResolve(p as DecisionResolveParams, broadcastEmit);
      broadcast({
        type: 'event',
        event: Events.DECISION_RESOLVED,
        payload: { id: (p as DecisionResolveParams).decisionId },
      });
      return dr;
    }

    // Nodes
    case 'node.connect': {
      requireNodeSession(authRuntime, state);
      const {
        machine,
        pid,
        protocolVersion,
        minimumProtocolVersion,
        runtimeVersion,
        minimumRuntimeVersion,
        capabilities,
        gatewayUrl,
        execCancellation,
        taskRuntime,
        conditionalWrites,
        terminalInputSequence,
        observationCapabilities,
      } = p as {
        machine: string;
        pid: number;
        protocolVersion?: string;
        minimumProtocolVersion?: string;
        runtimeVersion?: string;
        minimumRuntimeVersion?: string;
        capabilities?: import('@farmslot/protocol').RecipeRuntimeCapabilityDeclaration[];
        gatewayUrl?: unknown;
        execCancellation?: unknown;
        taskRuntime?: unknown;
        conditionalWrites?: unknown;
        terminalInputSequence?: unknown;
        observationCapabilities?: import('@farmslot/protocol').NodeObservationCapabilities;
      };
      let resolved = authRuntime.resolver.resolveSessionPrincipal(state);
      assertNativeMachineAssignment(
        machine,
        resolved.ok ? resolved.principal : undefined,
        authRuntime.store.snapshot().principals,
      );
      const peerVersions: PeerVersionDeclaration = {
        protocolVersion,
        minimumProtocolVersion,
        runtimeVersion,
        minimumRuntimeVersion,
      };
      const compatibility = peerVersionCompatibility(
        gatewayPeerVersions,
        peerVersions,
        'gateway',
        `node ${machine}`,
      );
      if (compatibility.compatible === false) {
        if (compatibility.status === 'invalid')
          throw new GatewayMethodError('INVALID_PARAMS', compatibility.reason!);
        broadcast({
          type: 'event',
          event: Events.NODE_VERSION_MISMATCH,
          payload: {
            machine,
            nodeVersion: protocolVersion,
            gatewayVersion: PROTOCOL_VERSION,
            reason: compatibility.reason,
          },
          seq: nextEventSeq(),
        });
        throw new GatewayMethodError('PROTOCOL_INCOMPATIBLE', compatibility.reason!, {
          userAction: 'Update the peer below the declared supported minimum, then reconnect.',
        });
      }
      if (
        (p as Record<string, unknown>).nativeSessions !== undefined &&
        state.authentication?.kind !== 'credential'
      )
        console.warn('[native node] declaration ignored: issued node credential required');
      const declareNativeSessions = () =>
        nativeNodeDeclaration(
          (p as Record<string, unknown>).nativeSessions,
          machine,
          resolved.ok ? resolved.principal : undefined,
          state.authentication?.kind === 'credential',
        );
      let nativeSessions = declareNativeSessions();
      const report: unknown = (p as Record<string, unknown>).farmPaths;
      if (report !== undefined && !isNodeFarmPaths(report))
        throw new Error('Invalid node FarmPaths report');
      const farmPaths = isNodeFarmPaths(report) ? report : undefined;
      // One live node per machine, decided after this connection's own checks and before any of
      // its side effects. Nothing below awaits until registerNode, so once the admission returns
      // no other node.connect for this machine runs in between.
      const admission = await admitNodeConnection(machine, pid, state.ws, {
        probe: probeConnectedNode,
        isStopping: isNodeSocketStopping,
        budgetMs: nodeAdmissionProbeMs(),
      });
      if (admission.kind === 'refused')
        throw new GatewayMethodError(admission.code, admission.message, {
          userAction:
            admission.code === 'NODE_ALREADY_CONNECTED'
              ? `Stop the duplicate node process for ${machine} (this one, or pid ${admission.incumbentPid}): only one node per machine may connect.`
              : 'Reconnect shortly.',
        });
      admission.release();
      // The probe awaited: this connection's socket and identity are read again.
      if (state.ws.readyState !== WebSocket.OPEN)
        throw new GatewayMethodError(
          'NODE_TRANSPORT_UNAVAILABLE',
          `Node ${machine} closed while it was admitted`,
        );
      requireNodeSession(authRuntime, state);
      resolved = authRuntime.resolver.resolveSessionPrincipal(state);
      assertNativeMachineAssignment(
        machine,
        resolved.ok ? resolved.principal : undefined,
        authRuntime.store.snapshot().principals,
      );
      nativeSessions = declareNativeSessions();
      if (nativeSessions) rememberNativeExecutionNode(machine, nativeSessions);
      const nativeObservationExecutables = nativeObservations.registrationExecutables(
        machine,
        nativeSessions,
      );
      const authentication = state.authentication ? { ...state.authentication } : undefined;
      const registeredClientKind = state.clientKind;
      const principalId = resolved.ok ? resolved.principal.id : undefined;
      const nativeAuthority =
        nativeSessions && principalId && authentication?.kind === 'credential'
          ? {
              principalId,
              valid: () => {
                if (
                  !state.authenticated ||
                  state.authentication?.kind !== 'credential' ||
                  state.authentication.credentialId !== authentication.credentialId ||
                  state.clientKind !== registeredClientKind ||
                  state.ws.readyState !== WebSocket.OPEN
                )
                  return false;
                const current = authRuntime.resolver.resolveSessionPrincipal({
                  authenticated: true,
                  authentication,
                  clientKind: 'node',
                });
                return (
                  current.ok &&
                  current.principal.id === principalId &&
                  current.principal.subject.type === 'node' &&
                  current.principal.subject.machine === machine &&
                  current.principal.subject.nativeOwnerPrincipalId ===
                    nativeSessions.ownerPrincipalId
                );
              },
            }
          : undefined;
      const nodeLink = nodeLinkCapabilities((p as Record<string, unknown>).nodeLink);
      const nodePrincipal =
        resolved.ok && resolved.principal.subject.type === 'node'
          ? { principalId: resolved.principal.id, generation: resolved.principal.generation ?? 0 }
          : undefined;
      const previousNativeNode = getNode(machine);
      if (previousNativeNode && previousNativeNode.ws !== state.ws)
        nativeConversations.disconnectNode(previousNativeNode.ws);
      registerNode(
        machine,
        pid,
        state.ws,
        protocolVersion,
        PROTOCOL_VERSION,
        nativeSessions,
        nativeAuthority,
        typeof gatewayUrl === 'string' ? gatewayUrl : undefined,
        execCancellation === true,
        {
          ...(observationCapabilities?.workers === 1 ? { workers: 1 as const } : {}),
          ...(observationCapabilities?.files === 1 ? { files: 1 as const } : {}),
          ...(observationCapabilities?.fileAppends === 1 ? { fileAppends: 1 as const } : {}),
          ...(observationCapabilities?.workspace === 1 ? { workspace: 1 as const } : {}),
          ...(observationCapabilities?.textReads === 1 ? { textReads: 1 as const } : {}),
          ...(observationCapabilities?.batchReads === 1 ? { batchReads: 1 as const } : {}),
          ...(observationCapabilities?.runnerAccounts === 1 ? { runnerAccounts: 1 as const } : {}),
        },
        () => {
          if (
            !state.authenticated ||
            state.ws.readyState !== WebSocket.OPEN ||
            state.authentication?.kind !== authentication?.kind ||
            (state.authentication?.kind === 'credential' &&
              authentication?.kind === 'credential' &&
              state.authentication.credentialId !== authentication.credentialId)
          )
            return false;
          const current = authRuntime.resolver.resolveSessionPrincipal(state);
          return (
            authRuntime.resolver.isSoloMode() ||
            (current.ok &&
              current.principal.id === principalId &&
              current.principal.subject.type === 'node' &&
              current.principal.subject.machine === machine)
          );
        },
        conditionalWrites === true,
        terminalInputSequence === true,
        {
          node: peerVersions,
          ...(farmPaths ? { farmPaths } : {}),
          gateway: gatewayPeerVersions,
          nodeLink,
          nodePrincipal,
          ...(taskRuntime === 1 ? { taskRuntime: 1 as const } : {}),
        },
      );
      if (admission.replaced)
        console.warn(
          `[node] replaced node ${machine} pid ${admission.replaced.pid} (${admission.replaced.verdict}) with pid ${pid}`,
        );
      // A silent incumbent's socket closes now; its close handler finds nothing left to unregister.
      admission.terminateAfterRegister?.terminate();
      nativeConversations.reconcile();
      nativeObservations.registrationChanged(
        machine,
        nativeSessions?.ownerPrincipalId,
        previousNativeNode?.ws,
        nativeObservationExecutables && {
          connection: state.ws,
          executables: nativeObservationExecutables,
        },
      );
      markMachineOnline(machine, capabilities);
      const versionMatch = compatibility.compatible;
      console.log(
        `Node connected: ${machine} (pid ${pid}) v=${protocolVersion ?? 'unknown'}; compatibility ${compatibility.status}`,
      );
      broadcast({
        type: 'event',
        event: Events.NODE_CONNECTED,
        payload: {
          machine,
          pid,
          ...peerVersions,
          versionMatch,
          compatibilityReason: compatibility.reason,
          capabilities,
        },
        seq: nextEventSeq(),
      });
      // Refresh this machine's slot branches now that node exec is available.
      // A plain loadFleetStatus(true) only rebroadcasts .farm-status.json, which can be stale
      // when the worker changed branches while the node/gateway was disconnected.
      refreshConnectedNodeBranches(machine, broadcast, nextEventSeq).catch((err) => {
        console.warn(`[server] branch refresh on node connect failed: ${(err as Error).message}`);
      });
      // Auto-subscribe agent to push metrics every 30s
      const subscribeFrame = {
        type: 'req' as const,
        id: `auto-metrics-${machine}`,
        method: 'system.metrics.subscribe',
        params: { intervalMs: 30_000 },
      };
      if (state.ws.readyState === WebSocket.OPEN) {
        state.ws.send(JSON.stringify(subscribeFrame));
      }
      // Tmux worker sampling lives on the node; the gateway only receives changed snapshots.
      if (state.ws.readyState === WebSocket.OPEN) {
        state.ws.send(
          JSON.stringify({
            type: 'req',
            id: `auto-tmux-workers-${machine}`,
            method: 'tmux.worker.watch.start',
            params: { intervalMs: 2_000 },
          }),
        );
      }
      // Resource watches are the default cache source for resource.list / device grids.
      // Full resource.health probes remain request-driven.
      if (shouldAutoStartResourceWatches()) {
        sendWatchInstructions(machine).catch((err) => {
          console.log(
            `[server] failed to send resource watches for ${machine}: ${(err as Error).message}`,
          );
        });
      }
      // Re-establish remote branch watches after node reconnect only when
      // branch watchers were explicitly enabled at startup. Otherwise reconnects
      // would populate activeWatches without the poller that services them.
      if (ENABLE_BRANCH_WATCHERS) {
        restartBranchWatchesForMachine(machine).catch((err) => {
          console.log(
            `[server] failed to restart branch watches for ${machine}: ${(err as Error).message}`,
          );
        });
      }
      // A capability cleanup that failed while this node was away stays an
      // `error` lease that refuses every acquire; a gateway restart reconciles
      // leases before remote nodes reconnect. Retry it now the node is back.
      retryRuntimeCapabilityCleanupOnNode(machine).catch((err) => {
        console.log(
          `[server] failed to retry capability cleanup for ${machine}: ${(err as Error).message}`,
        );
      });
      // Task watches on this node's slots: a node that registers after startup
      // has none, and a reconnecting one lost those of its last connection.
      startWatchingActiveSlots({ machine }).catch((err) => {
        console.log(
          `[server] failed to restart task watches for ${machine}: ${(err as Error).message}`,
        );
      });
      // Re-subscribe stashed screen sessions from previous connection
      resubscribeAgentScreenSessions(machine).catch((err) => {
        console.log(
          `[server] failed to resub screen sessions for ${machine}: ${(err as Error).message}`,
        );
      });
      return {
        registered: true,
        ...gatewayPeerVersions,
        ...(nodeLink ? { nodeLink } : {}),
        ...(nativeObservationExecutables ? { nativeObservationExecutables } : {}),
      };
    }
    case Methods.SOURCES_STATUS: {
      const caller = sourceRpcCaller(authRuntime, state, method);
      const result = await sourcesStatus(p as import('@farmslot/protocol').SourcesStatusParams);
      caller.authorize();
      return result;
    }
    case Methods.SOURCES_SYNC:
      return sourcesSync(
        p as import('@farmslot/protocol').SourcesSyncParams,
        sourceRpcCaller(authRuntime, state, method),
      );
    case Methods.SOURCES_PIN:
    case Methods.SOURCES_UNPIN: {
      const caller = sourceRpcCaller(authRuntime, state, method);
      return method === Methods.SOURCES_PIN
        ? sourcesPin(p as import('@farmslot/protocol').SourcesPinParams, caller)
        : sourcesUnpin(p as import('@farmslot/protocol').SourcesUnpinParams, caller);
    }
    case Methods.NODES_LIST:
      return {
        nodes: getAllNodes(),
        gatewayProtocolVersion: PROTOCOL_VERSION,
        gatewayCompatibility: gatewayPeerVersions,
      };

    case Methods.NODE_DEPLOY: {
      const { machine } = p as { machine: string };
      const { execFile } = await import('node:child_process');
      const { resolve } = await import('node:path');
      const scriptPath = resolve(farmslotRoot(), 'scripts/deploy-node.sh');
      return new Promise((res) => {
        execFile('bash', [scriptPath, machine], { timeout: 120_000 }, (err, stdout, stderr) => {
          if (err) {
            res({ machine, success: false, output: (stderr || '') + '\n' + (err.message || '') });
          } else {
            res({ machine, success: true, output: stdout });
          }
        });
      });
    }

    // Task progress
    case Methods.TASK_PROGRESS:
      return taskProgress(p as TaskProgressParams);

    // Config
    case Methods.CONFIG_POOLS:
      return configPools();
    case Methods.CONFIG_POOL:
      return configPool(p as ConfigPoolParams);
    case Methods.CONFIG_POOL_RAW:
      return configPoolRaw(p as ConfigPoolParams);
    case Methods.CONFIG_PROJECTS:
      return configProjects();
    case Methods.CONFIG_GITHUB_ACCOUNTS:
      return configGitHubAccounts(params, {
        legacyClientId: state.id,
        legacyInterest: !upstreamObservers.manages(state, Methods.CONFIG_GITHUB_ACCOUNTS),
      });
    case Methods.CONFIG_PROJECT:
      return configProject(p as ConfigProjectParams);
    case Methods.CONFIG_TEMPLATES:
      return configTemplates(p as ConfigTemplatesParams);
    case Methods.CONFIG_TEMPLATE_PREVIEW:
      return configTemplatePreview(p as ConfigTemplatePreviewParams);
    case Methods.CONFIG_TEMPLATE_OPTIONS:
      return configTemplateOptions(p as ConfigTemplateOptionsParams);
    case Methods.CONFIG_SLOT_UPDATE: {
      const result = await configSlotUpdate(p as ConfigSlotUpdateParams);
      // Trigger fleet refresh so all clients see updated state
      await fleetRefresh();
      return result;
    }
    case Methods.CONFIG_POOL_UPDATE: {
      const result = await configPoolUpdate(p as ConfigPoolUpdateParams);
      await fleetRefresh();
      return result;
    }
    case Methods.CONFIG_PROJECT_AUTO_RECOVERY_UPDATE:
      return configProjectAutoRecoveryUpdate(p as ConfigProjectAutoRecoveryUpdateParams);
    case Methods.CONFIG_PROJECT_BACKLOG_UPDATE:
      return configProjectBacklogUpdate(p as ConfigProjectBacklogUpdateParams);
    case Methods.PROJECT_INTEGRATION_STATUS:
      return projectIntegrationStatus(p as ProjectIntegrationMaturityParams);

    // Filesystem
    case Methods.FS_LIST:
      return fsList(p as FsListParams);
    case Methods.FS_READ:
      return fsRead(p as FsReadParams);
    case Methods.FS_WRITE:
      return fsWrite(p as FsWriteParams);
    case Methods.FS_RENAME:
      return fsRename(p as FsRenameParams);
    case Methods.FS_DELETE:
      return fsDelete(p as FsDeleteParams);
    case Methods.FS_REVEAL:
      return fsReveal(p as FsRevealParams);
    case Methods.FS_MKDIR:
      return fsMkdir(p as FsMkdirParams);

    // Workspace — Metro logs
    case Methods.WORKSPACE_METRO_SUBSCRIBE:
      return metroSubscribe(p as WorkspaceMetroSubscribeParams, emit, state.id);
    case Methods.WORKSPACE_METRO_UNSUBSCRIBE:
      return metroUnsubscribe(p as WorkspaceMetroUnsubscribeParams, state.id);

    // Diagnostics
    case Methods.DIAGNOSTICS_RUN:
      return diagnosticsRun(p as DiagnosticsRunParams);
    case Methods.FILE_TRANSFER_SMOKE:
    case Methods.DIAGNOSTICS_FILE_TRANSFER_SMOKE:
      return fileTransferSmoke(p as import('@farmslot/protocol').FileTransferSmokeParams);
    case Methods.DIAGNOSTICS_FILE_TRANSFER_REMOTE_E2E:
      return fileTransferRemoteE2e(p as import('@farmslot/protocol').FileTransferRemoteE2eParams);
    case Methods.FILE_TRANSFER_CANCEL:
      return fileTransferCancel(p as import('@farmslot/protocol').FileTransferCancelParams);
    case Methods.FILE_TRANSFER_LIST:
      return fileTransferList(p as import('@farmslot/protocol').FileTransferListParams);

    // Search
    case Methods.SEARCH_QUERY:
      return searchQuery(p as SearchQueryParams);

    // Git
    case Methods.GIT_STATUS:
      return gitStatus(p as GitStatusParams);
    case Methods.GIT_DIFF:
      return gitDiff(p as GitDiffParams);
    case Methods.GIT_LOG:
      return gitLog(p as GitLogParams);
    case Methods.GIT_SHOW:
      return (p as { paths?: unknown }).paths !== undefined
        ? gitShowBatch(p as GitShowBatchParams)
        : gitShow(p as GitShowParams);
    case Methods.GIT_FILES:
      return gitFiles(p as GitFilesParams);
    case Methods.GIT_STAGE:
      return gitStage(p as GitStageParams);
    case Methods.GIT_UNSTAGE:
      return gitUnstage(p as GitUnstageParams);
    case Methods.GIT_DISCARD:
      return gitDiscard(p as GitDiscardParams);
    case Methods.GIT_BRANCH_DIFF:
      return gitBranchDiff(p as GitBranchDiffParams);

    // Tmux control
    case Methods.TMUX_SPLIT:
      return tmuxSplit(p as TmuxSplitParams);
    case Methods.TMUX_SELECT_PANE:
      return tmuxSelectPane(p as TmuxSelectPaneParams);
    case Methods.TMUX_KILL_PANE:
      return tmuxKillPane(p as TmuxKillPaneParams);
    case Methods.TMUX_ZOOM_PANE:
      return tmuxZoomPane(p as TmuxZoomPaneParams);
    case Methods.TMUX_NEW_WINDOW:
      return tmuxNewWindow(p as TmuxNewWindowParams);
    case Methods.TMUX_SELECT_WINDOW:
      return tmuxSelectWindow(p as TmuxSelectWindowParams);
    case Methods.TMUX_RENAME_WINDOW:
      return tmuxRenameWindow(p as TmuxRenameWindowParams);
    case Methods.TMUX_LIST:
      return tmuxList(p as TmuxListParams);
    case Methods.TMUX_WORKER_LIST:
      return tmuxWorkerList((p ?? {}) as TmuxWorkerListParams);
    case Methods.TMUX_WORKER_CREATE_SESSION:
      return tmuxWorkerCreateSession(p as TmuxWorkerCreateSessionParams);
    case Methods.TMUX_WORKER_END_SESSION:
      return tmuxWorkerEndSession(p as TmuxWorkerEndSessionParams);
    case Methods.TMUX_WORKER_RESTORE:
      return restoreTmuxWorker(p as TmuxWorkerRestoreParams);
    case Methods.TMUX_SEND_KEYS:
      return tmuxSendKeys(p as TmuxSendKeysParams);
    case Methods.TMUX_PASTE_TEXT:
      return tmuxPasteText(p as TmuxPasteTextParams);
    case Methods.TMUX_SYNCHRONIZE_PANES:
      return tmuxSynchronizePanes(p as TmuxSynchronizePanesParams);

    // Stream
    case Methods.STREAM_SUBSCRIBE: {
      const sub = p as StreamSubscribeParams;
      const feedKey = `${sub.slotId}:${sub.resourceId ?? sub.platform ?? 'auto'}`;
      // Clean up existing subscription for this feed
      const oldScreenHandler = state.screenHandlers.get(feedKey);
      if (oldScreenHandler) {
        streamUnsubscribe(state.ws, feedKey, oldScreenHandler, sub.resourceId);
        state.screenHandlers.delete(feedKey);
      }
      const { handler, key, resourceIndex } = await streamSubscribe(sub, state.ws, sub.slotId);
      state.screenHandlers.set(key, handler);
      return { ok: true, resourceIndex };
    }
    case Methods.STREAM_UNSUBSCRIBE: {
      const unsub = p as StreamUnsubscribeParams;
      const targetKey = unsub.resourceId ?? unsub.platform;
      for (const [key, handler] of state.screenHandlers) {
        if (!key.startsWith(unsub.slotId + ':')) continue;
        if (targetKey && key !== `${unsub.slotId}:${targetKey}`) continue;
        streamUnsubscribe(state.ws, key, handler, unsub.resourceId);
        state.screenHandlers.delete(key);
      }
      return { ok: true };
    }

    // Resources
    case Methods.RESOURCE_LIST:
      return resourceList(p as ResourceListParams);
    case Methods.RESOURCE_CONTROL:
      return resourceControl(p as ResourceControlParams);
    case Methods.RESOURCE_HEALTH:
      return resourceHealth(p as ResourceHealthParams);
    case Methods.RESOURCE_CLEANUP:
      return resourceCleanup(p as ResourceCleanupParams);
    case Methods.RESOURCE_WATCH_SET_ENABLED:
      return resourceWatchSetEnabled(p as ResourceWatchSetEnabledParams);
    case Methods.RESOURCE_PRESSURE_SNAPSHOT:
      return resourcePressureSnapshot(p as ResourcePressureSnapshotParams);
    case Methods.RESOURCE_PRESSURE_HISTORY:
      return resourcePressureHistory(
        p as import('@farmslot/protocol').ResourcePressureHistoryParams,
      );
    case Methods.MACHINE_PAUSE_PREVIEW:
      return machinePausePreview(p as MachinePausePreviewParams);
    case Methods.MACHINE_PAUSE_EXECUTE:
      return machinePauseExecute(p as MachinePauseExecuteParams);
    case Methods.MACHINE_PAUSE_STATUS:
      return machinePauseStatus((p as MachinePauseStatusParams).machine);
    case Methods.MACHINE_PAUSE_RESTORE:
      return machinePauseRestore(p as MachinePauseRestoreParams);
    case Methods.RESOURCE_DEVICE_INVENTORY:
      return resourceDeviceInventory(p as DeviceInventoryParams);
    case Methods.RUNTIME_CAPABILITY_LIST:
      return runtimeCapabilityList(p as RuntimeCapabilityListParams);
    case Methods.RUNTIME_CAPABILITY_ACQUIRE:
      return runtimeCapabilityAcquire(p as RuntimeCapabilityAcquireParams);
    case Methods.RUNTIME_CAPABILITY_RELEASE:
      return runtimeCapabilityRelease(p as RuntimeCapabilityReleaseParams);
    case Methods.RUNTIME_CAPABILITY_STATUS:
      return runtimeCapabilityStatus(p as RuntimeCapabilityStatusParams);
    case Methods.RUNTIME_CAPABILITY_STOP_WARM:
      return runtimeCapabilityStopWarm(p as RuntimeCapabilityStopWarmParams);
    case Methods.RUNTIME_POSTURE_STATUS:
      return runtimePostureStatus(p as RuntimePostureStatusParams);
    case Methods.RUNTIME_POSTURE_PREVIEW:
      return runtimePosturePreview(p as RuntimePosturePreviewParams);
    case Methods.RUNTIME_POSTURE_APPLY:
      return runtimePostureApply(p as RuntimePostureApplyParams);

    // Fine-tuning data export
    case Methods.FINETUNE_INDEX:
      return finetuneIndex(p as FinetuneIndexParams);
    case Methods.FINETUNE_EXPORT_SFT:
      return finetuneExportSFT(p as FinetuneExportSFTParams);
    case Methods.FINETUNE_EXPORT_DPO:
      return finetuneExportDPO(p as FinetuneExportDPOParams);

    // LLM Auth
    case Methods.LLM_AUTH_LIST:
      return llmAuthList();
    case Methods.LLM_AUTH_ADD:
      return llmAuthAdd(p as LLMAuthAddParams);
    case Methods.LLM_AUTH_REMOVE:
      return llmAuthRemove(p as LLMAuthRemoveParams);
    case Methods.LLM_AUTH_TEST:
      return llmAuthTest(p as LLMAuthTestParams);
    case Methods.LLM_AUTH_IMPORT:
      return llmAuthImport(p as LLMAuthImportParams);
    case Methods.LLM_AUTH_REFRESH:
      return llmAuthRefresh(p as LLMAuthRefreshParams);
    case Methods.LLM_AUTH_LOGIN:
      return llmAuthLogin(p as LLMAuthLoginParams, emit);

    // LLM Config
    case Methods.LLM_CONFIG_GET:
      return llmConfigGet();
    case Methods.LLM_CONFIG_SET:
      return llmConfigSet(p as LLMConfigSetParams);
    case Methods.LLM_TIERS:
      return llmTiers();

    // Structured assessment providers
    case Methods.ASSESSMENT_EVALUATE:
      return assessmentEvaluate(p as AssessmentEvaluationParams);
    case Methods.ASSESSMENT_GET:
      return assessmentGet(p as AssessmentRecordParams);
    case Methods.ASSESSMENT_REPORT:
      return assessmentExport(p as AssessmentReportParams);
    case Methods.ASSESSMENT_LIST:
      return assessmentList(p as AssessmentHistoryParams);
    case Methods.ASSESSMENT_FEEDBACK:
      return assessmentFeedback(p as AssessmentFeedbackParams);
    case Methods.ASSESSMENT_SUMMARY:
      return assessmentSummary();
    case Methods.FAILURE_TRIAGE_GET:
      return failureTriageGet(p as FailureTriageGetParams);
    case Methods.FAILURE_TRIAGE_ANALYZE:
      return failureTriageAnalyze(p as FailureTriageAnalyzeParams);
    case Methods.FAILURE_TRIAGE_FEEDBACK:
      return failureTriageFeedback(p as FailureTriageFeedbackParams);
    case Methods.ASSESSMENT_STATUS:
      return assessmentStatus();
    case Methods.ASSESSMENT_TEST:
      return assessmentTest(p as AssessmentTestParams);
    case Methods.ASSESSMENT_SUGGESTION_PREVIEW:
      return assessmentSuggestionPreview(p as AssessmentSuggestionInput);
    case Methods.ASSESSMENT_SUGGESTION_ANALYZE:
      return assessmentSuggestionAnalyze(p as AssessmentSuggestionAnalyzeParams);

    // Node Health
    case Methods.NODE_HEALTH: {
      const nhp = p as NodeHealthParams;
      const health = getMachineHealth(nhp.machine);
      if (!health) throw new Error(`No health data for machine: ${nhp.machine}`);
      return { health } satisfies NodeHealthResult;
    }
    case Methods.NODE_HEALTH_ALL:
      return { machines: getAllMachineHealth() } satisfies NodeHealthAllResult;

    // Co-Pilot Chat
    case Methods.CHAT_ARCHIVE:
      return chatArchive(p as ChatHistoryParams);
    case Methods.CHAT_CLEAR:
      return chatClear(p as ChatClearParams);
    case Methods.CHAT_NEW:
      return chatNew(p as ChatNewParams, emit);
    case Methods.CHAT_SESSIONS:
      return chatSessions();
    case Methods.CHAT_SESSION_CREATE:
      return chatSessionCreate(p as ChatSessionCreateParams);
    case Methods.CHAT_SESSION_DELETE:
      return chatSessionDelete(p as ChatSessionDeleteParams);
    case Methods.CHAT_SESSIONS_BULK_DELETE:
      return chatSessionsBulkDelete(p as ChatSessionsBulkDeleteParams);
    case Methods.CHAT_SESSION_PIN:
      return chatSessionPin(p as ChatSessionPinParams);
    case Methods.CHAT_SCREEN_EVIDENCE:
      return chatScreenEvidence(p as ChatScreenEvidenceParams);
    case Methods.CHAT_OBSERVER_EVIDENCE:
      return chatObserverEvidence(p as ChatObserverEvidenceParams);
    case Methods.CHAT_SAVE_MEMORY:
      return chatSaveMemory(p as ChatSaveMemoryParams, emit);
    case Methods.CHAT_CONFIRM_ACTION:
      return chatConfirmAction(p as ChatConfirmActionParams, emit);
    case Methods.CHAT_LIST_ACTIONS:
      return chatListActions(p as ChatListActionsParams);
    case Methods.CHAT_CONTEXT:
      return chatContext();
    case Methods.CHAT_SESSION_CONTEXT:
      return chatSessionContext(p as ChatSessionContextParams);
    case Methods.COPILOT_STATUS:
      return copilotStatus();
    case Methods.COPILOT_CONFIGURE:
      return copilotConfigure(p as CopilotConfigureParams, authorizeInteractiveCommand);
    case Methods.COPILOT_START:
      return copilotStart(p as CopilotStartParams, authorizeInteractiveCommand);
    case Methods.COPILOT_STOP:
      return copilotStop(p as CopilotStopParams, authorizeInteractiveCommand);
    case Methods.COPILOT_SOUL_GET:
      return copilotSoulGet();
    case Methods.COPILOT_SOUL_SET:
      return copilotSoulSet(p as CopilotSoulSetParams, authorizeInteractiveCommand);
    case Methods.COPILOT_MEMORY_GET:
      return copilotMemoryGet();
    case Methods.COPILOT_MEMORY_SET:
      return copilotMemorySet(p as CopilotMemorySetParams, authorizeInteractiveCommand);
    case Methods.COPILOT_MEMORY_APPEND:
      return copilotMemoryAppend(p as CopilotMemoryAppendParams, authorizeInteractiveCommand);
    case Methods.COPILOT_ARTIFACTS_LIST:
      return copilotArtifactsList(p as CopilotArtifactsListParams);
    case Methods.COPILOT_ARTIFACTS_GET:
      return copilotArtifactsGet(p as CopilotArtifactsGetParams);
    case Methods.COPILOT_ARTIFACTS_REGISTER:
      return copilotArtifactsRegister(
        p as CopilotArtifactsRegisterParams,
        authorizeInteractiveCommand,
      );
    // Improvement
    case Methods.IMPROVEMENT_CHAT:
      return improvementChat(p as ImprovementChatParams, emit);
    case Methods.IMPROVEMENT_APPLY:
      return improvementApply(p as ImprovementApplyParams, emit);

    // Screen Thumbnails
    case Methods.SCREEN_THUMBNAIL:
      if (!state.thumbnailSubscribed) {
        state.thumbnailSubscribed = true;
        subscribeThumbnails();
      }
      return { thumbnails: getAllThumbnails() };

    // Recipe
    case Methods.RECIPE_RERUN:
      return recipeRerun(p as RecipeRerunParams, emit);
    case Methods.RECIPE_COMMAND:
      return recipeCommand(p as RecipeCommandParams);
    case Methods.RECIPE_PROJECT_HOOK_COMMAND:
      return recipeProjectHookCommand(p as RecipeProjectHookCommandParams);
    case Methods.RECIPE_PROJECT_HOOK_RUN:
      return recipeProjectHookRun(p as RecipeProjectHookRunParams);
    case Methods.RECIPE_CANCEL:
      return recipeCancel(p as RecipeCancelParams);

    case Methods.COPILOT_FORMAT_INSTRUCTION:
      return copilotFormatInstruction(p as CopilotFormatInstructionParams);
    case Methods.PAIRING_CANDIDATES:
      return pairingCandidates(p as PairingCandidatesParams);
    case Methods.PAIRING_CREATE:
      return pairingCreate(p as PairingCreateParams, authRuntime);

    default:
      throw new Error(`Unknown method: ${method}`);
  }
}
