// planning.ts — Dispatch, backlog, work-graph, roadmap, and analytics routes

import {
  type BacklogArchiveParams,
  type BacklogAutoDispatchTickParams,
  type BacklogCloseShippedParams,
  type BacklogCreateParams,
  type BacklogDeleteParams,
  type BacklogDequeueParams,
  type BacklogEnqueueParams,
  type BacklogMarkReadyParams,
  type BacklogReconcileRunParams,
  type BacklogRefinementSessionGetParams,
  type BacklogRefineParams,
  type BacklogSpecGetParams,
  type BacklogUpcomingParams,
  type BacklogUpdateParams,
  type DispatchCandidatesParams,
  type DispatchMatchProjectParams,
  type DispatchPreviewParams,
  type DispatchQueueAddParams,
  type DispatchQueueRemoveOrphanParams,
  type DispatchQueueRemoveParams,
  type DispatchQueueReorderParams,
  type DispatchQueueUpdateParams,
  Methods,
  type PressureAdmissionSetEnabledParams,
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
  type WorkGraphActivateParams,
  type WorkGraphAddEdgeParams,
  type WorkGraphAddNodeParams,
  type WorkGraphAddNodesBatchParams,
  type WorkGraphArchiveParams,
  type WorkGraphAttachRunParams,
  type WorkGraphCardRemoveParams,
  type WorkGraphCardTransitionParams,
  type WorkGraphCardUpsertParams,
  type WorkGraphCloneParams,
  type WorkGraphCreateParams,
  type WorkGraphDeleteParams,
  type WorkGraphGateResolveParams,
  type WorkGraphGoalActivateParams,
  type WorkGraphGoalConfigureParams,
  type WorkGraphPauseParams,
  type WorkGraphProposeStackSplitParams,
  type WorkGraphRemoveEdgeParams,
  type WorkGraphRemoveNodeParams,
  type WorkGraphReorderLaneParams,
  type WorkGraphRetryParams,
  type WorkGraphSchedulerTickParams,
  type WorkGraphUpdateNodeParams,
  type WorkGraphUpsertEdgeParams,
} from '@farmslot/protocol';
import { analyticsQueryParams } from '@farmslot/protocol/client-cache';

import { analyticsBackfill, analyticsQuery } from '../../methods/analytics.js';
import {
  backlogArchive,
  backlogAutoDispatchTick,
  backlogCloseShipped,
  backlogCreate,
  backlogDelete,
  backlogDequeue,
  backlogEnqueue,
  backlogMarkReady,
  backlogReconcileRun,
  backlogRefine,
  backlogRefinementSessionGet,
  backlogSpecGet,
  backlogUpcoming,
  backlogUpdate,
} from '../../methods/backlog.js';
import {
  dispatchCandidates,
  dispatchMatchProject,
  dispatchPreview,
  dispatchQueueAdd,
  dispatchQueueRemove,
  dispatchQueueRemoveOrphan,
  dispatchQueueReorder,
  dispatchQueueUpdate,
  getPressureAdmissionControl,
  setPressureAdmissionEnabled,
} from '../../methods/dispatch.js';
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
} from '../../methods/roadmap.js';
import {
  workGraphActivate,
  workGraphAddEdge,
  workGraphAddNode,
  workGraphAddNodesBatch,
  workGraphArchive,
  workGraphAttachRun,
  workGraphCardRemove,
  workGraphCardTransition,
  workGraphCardUpsert,
  workGraphClone,
  workGraphCreate,
  workGraphDelete,
  workGraphGateResolve,
  workGraphGoalActivate,
  workGraphGoalConfigure,
  workGraphPause,
  workGraphProposeStackSplit,
  workGraphRemoveEdge,
  workGraphRemoveNode,
  workGraphReorderLane,
  workGraphRetry,
  workGraphSchedulerTick,
  workGraphUpdateNode,
  workGraphUpsertEdge,
} from '../../methods/work-graph.js';

import { type DomainRouteTable, routePrincipal, sourceRpcCaller } from './types.js';

export const planningRoutes: DomainRouteTable = {
  // Dispatch (dispatch.queue.list stays directly in route-method.ts for static operator allowlist)
  [Methods.DISPATCH_PREVIEW]: (p) => dispatchPreview(p as DispatchPreviewParams),
  [Methods.DISPATCH_PRESSURE_ADMISSION_GET]: () => getPressureAdmissionControl(),
  [Methods.DISPATCH_PRESSURE_ADMISSION_SET_ENABLED]: (p) =>
    setPressureAdmissionEnabled(p as PressureAdmissionSetEnabledParams),
  [Methods.DISPATCH_MATCH_PROJECT]: (p) => dispatchMatchProject(p as DispatchMatchProjectParams),
  [Methods.DISPATCH_CANDIDATES]: (p) => dispatchCandidates(p as DispatchCandidatesParams),
  [Methods.DISPATCH_QUEUE_ADD]: (p, { authRuntime, state }) =>
    dispatchQueueAdd(
      p as DispatchQueueAddParams,
      false,
      (p as DispatchQueueAddParams).sourceSelections?.length
        ? sourceRpcCaller(authRuntime, state, Methods.SOURCES_PIN).authorize
        : undefined,
    ),
  [Methods.DISPATCH_QUEUE_REMOVE]: (p) => dispatchQueueRemove(p as DispatchQueueRemoveParams),
  [Methods.DISPATCH_QUEUE_REMOVE_ORPHAN]: (p) =>
    dispatchQueueRemoveOrphan(p as DispatchQueueRemoveOrphanParams),
  [Methods.DISPATCH_QUEUE_UPDATE]: (p, { authRuntime, state }) =>
    dispatchQueueUpdate(
      p as DispatchQueueUpdateParams,
      (p as DispatchQueueUpdateParams).sourceSelections?.length
        ? sourceRpcCaller(authRuntime, state, Methods.SOURCES_PIN).authorize
        : undefined,
    ),
  [Methods.DISPATCH_QUEUE_REORDER]: (p) => dispatchQueueReorder(p as DispatchQueueReorderParams),

  // Backlog (backlog.list stays directly in route-method.ts for static operator allowlist)
  [Methods.BACKLOG_CREATE]: (p) => backlogCreate(p as BacklogCreateParams),
  [Methods.BACKLOG_UPDATE]: (p) => backlogUpdate(p as BacklogUpdateParams),
  [Methods.BACKLOG_DELETE]: (p) => backlogDelete(p as BacklogDeleteParams),
  [Methods.BACKLOG_MARK_READY]: (p) => backlogMarkReady(p as BacklogMarkReadyParams),
  [Methods.BACKLOG_ARCHIVE]: (p) => backlogArchive(p as BacklogArchiveParams),
  [Methods.BACKLOG_ENQUEUE]: (p, { broadcast, nextEventSeq }) =>
    backlogEnqueue(p as BacklogEnqueueParams, (event, payload) => {
      broadcast({ type: 'event', event, payload, seq: nextEventSeq() });
    }),
  [Methods.BACKLOG_DEQUEUE]: (p) => backlogDequeue(p as BacklogDequeueParams),
  [Methods.BACKLOG_AUTO_DISPATCH_TICK]: (p) =>
    backlogAutoDispatchTick((p ?? {}) as BacklogAutoDispatchTickParams),
  [Methods.BACKLOG_UPCOMING]: (p) => backlogUpcoming((p ?? {}) as BacklogUpcomingParams),
  [Methods.BACKLOG_SPEC_GET]: (p) => backlogSpecGet(p as BacklogSpecGetParams),
  [Methods.BACKLOG_RECONCILE_RUN]: (p, { broadcast, nextEventSeq }) =>
    backlogReconcileRun(p as BacklogReconcileRunParams, (event, payload) => {
      broadcast({ type: 'event', event, payload, seq: nextEventSeq() });
    }),
  [Methods.BACKLOG_CLOSE_SHIPPED]: (p, { broadcast, nextEventSeq }) =>
    backlogCloseShipped(p as BacklogCloseShippedParams, (event, payload) => {
      broadcast({ type: 'event', event, payload, seq: nextEventSeq() });
    }),
  [Methods.BACKLOG_REFINE]: (p, ctx) =>
    backlogRefine(p as BacklogRefineParams, routePrincipal(ctx)),
  [Methods.BACKLOG_REFINEMENT_SESSION_GET]: (p, ctx) =>
    backlogRefinementSessionGet(p as BacklogRefinementSessionGetParams, routePrincipal(ctx)),

  // Work Graph (workGraph.get and workGraph.list stay directly in route-method.ts)
  [Methods.WORK_GRAPH_CREATE]: (p) => workGraphCreate(p as WorkGraphCreateParams),
  [Methods.WORK_GRAPH_ADD_NODE]: (p) => workGraphAddNode(p as WorkGraphAddNodeParams),
  [Methods.WORK_GRAPH_ADD_NODES_BATCH]: (p) =>
    workGraphAddNodesBatch(p as WorkGraphAddNodesBatchParams),
  [Methods.WORK_GRAPH_ADD_EDGE]: (p) => workGraphAddEdge(p as WorkGraphAddEdgeParams),
  [Methods.WORK_GRAPH_UPSERT_EDGE]: (p) => workGraphUpsertEdge(p as WorkGraphUpsertEdgeParams),
  [Methods.WORK_GRAPH_REMOVE_NODE]: (p) => workGraphRemoveNode(p as WorkGraphRemoveNodeParams),
  [Methods.WORK_GRAPH_REMOVE_EDGE]: (p) => workGraphRemoveEdge(p as WorkGraphRemoveEdgeParams),
  [Methods.WORK_GRAPH_REORDER_LANE]: (p) => workGraphReorderLane(p as WorkGraphReorderLaneParams),
  [Methods.WORK_GRAPH_UPDATE_NODE]: (p) => workGraphUpdateNode(p as WorkGraphUpdateNodeParams),
  [Methods.WORK_GRAPH_ACTIVATE]: (p) => workGraphActivate(p as WorkGraphActivateParams),
  [Methods.WORK_GRAPH_PAUSE]: (p) => workGraphPause(p as WorkGraphPauseParams),
  [Methods.WORK_GRAPH_ATTACH_RUN]: (p) => workGraphAttachRun(p as WorkGraphAttachRunParams),
  [Methods.WORK_GRAPH_RETRY]: (p) => workGraphRetry(p as WorkGraphRetryParams),
  [Methods.WORK_GRAPH_GATE_RESOLVE]: (p) => workGraphGateResolve(p as WorkGraphGateResolveParams),
  [Methods.WORK_GRAPH_SCHEDULER_TICK]: (p) =>
    workGraphSchedulerTick((p ?? {}) as WorkGraphSchedulerTickParams),
  [Methods.WORK_GRAPH_PROPOSE_STACK_SPLIT]: (p) =>
    workGraphProposeStackSplit(p as WorkGraphProposeStackSplitParams),
  [Methods.WORK_GRAPH_GOAL_CONFIGURE]: (p) =>
    workGraphGoalConfigure(p as WorkGraphGoalConfigureParams),
  [Methods.WORK_GRAPH_CLONE]: (p) => workGraphClone(p as WorkGraphCloneParams),
  [Methods.WORK_GRAPH_ARCHIVE]: (p) => workGraphArchive(p as WorkGraphArchiveParams),
  [Methods.WORK_GRAPH_DELETE]: (p) => workGraphDelete(p as WorkGraphDeleteParams),
  [Methods.WORK_GRAPH_CARD_UPSERT]: (p) => workGraphCardUpsert(p as WorkGraphCardUpsertParams),
  [Methods.WORK_GRAPH_CARD_REMOVE]: (p) => workGraphCardRemove(p as WorkGraphCardRemoveParams),
  [Methods.WORK_GRAPH_CARD_TRANSITION]: (p) =>
    workGraphCardTransition(p as WorkGraphCardTransitionParams),
  [Methods.WORK_GRAPH_GOAL_ACTIVATE]: (p, { authorizeInteractiveCommand }) => {
    authorizeInteractiveCommand();
    return workGraphGoalActivate(p as WorkGraphGoalActivateParams);
  },

  // Roadmap
  [Methods.ROADMAP_LIST]: (p) => roadmapList((p ?? {}) as RoadmapListParams),
  [Methods.ROADMAP_GET]: (p) => roadmapGet(p as RoadmapGetParams),
  [Methods.ROADMAP_SAVE]: (p) => roadmapSave(p as RoadmapSaveParams),
  [Methods.ROADMAP_DELETE]: (p) => roadmapDelete(p as RoadmapDeleteParams),
  [Methods.ROADMAP_REFINE]: (p, ctx) =>
    roadmapRefine(p as RoadmapRefineParams, routePrincipal(ctx)),
  [Methods.ROADMAP_REFINEMENT_SESSION_GET]: (p, ctx) =>
    roadmapRefinementSessionGet(p as RoadmapRefinementSessionGetParams, routePrincipal(ctx)),
  [Methods.ROADMAP_PROMPT_GET]: (p) => roadmapPromptGet(p as RoadmapPromptGetParams),
  [Methods.ROADMAP_PROMOTION_DRAFT_LIST]: (p) =>
    roadmapPromotionDraftList(p as RoadmapPromotionDraftListParams),
  [Methods.ROADMAP_PROMOTION_DRAFT_GET]: (p) =>
    roadmapPromotionDraftGet(p as RoadmapPromotionDraftGetParams),
  [Methods.ROADMAP_PROMOTION_DRAFT_SAVE]: (p) =>
    roadmapPromotionDraftSave(p as RoadmapPromotionDraftSaveParams),
  [Methods.ROADMAP_PROMOTE]: (p) => roadmapPromote(p as RoadmapPromoteParams),

  // Pipeline-ops analytics
  [Methods.ANALYTICS_QUERY]: (p) => analyticsQuery(analyticsQueryParams(p)),
  [Methods.ANALYTICS_BACKFILL]: (p) =>
    analyticsBackfill({
      enrich: typeof p === 'object' && p !== null && 'enrich' in p && p.enrich === true,
    }),
};
