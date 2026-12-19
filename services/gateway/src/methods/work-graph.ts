import type {
  WorkGraphActivateParams,
  WorkGraphAddEdgeParams,
  WorkGraphAddNodeParams,
  WorkGraphAddNodesBatchParams,
  WorkGraphArchiveParams,
  WorkGraphAttachRunParams,
  WorkGraphCardListParams,
  WorkGraphCardRemoveParams,
  WorkGraphCardTransitionParams,
  WorkGraphCardUpsertParams,
  WorkGraphCloneParams,
  WorkGraphCreateParams,
  WorkGraphDeleteParams,
  WorkGraphGateResolveParams,
  WorkGraphGetParams,
  WorkGraphGoalActivateParams,
  WorkGraphGoalConfigureParams,
  WorkGraphListRpcParams,
  WorkGraphPauseParams,
  WorkGraphProposeStackSplitParams,
  WorkGraphRemoveEdgeParams,
  WorkGraphRemoveNodeParams,
  WorkGraphReorderLaneParams,
  WorkGraphRetryParams,
  WorkGraphSchedulerTickParams,
  WorkGraphUpdateNodeParams,
  WorkGraphUpsertEdgeParams,
} from '@farmslot/protocol';

import { currentSessionOriginator, workAuthorshipNotice } from '../security/work-originator.js';
import { cloneWorkGraph } from '../work-graph/clone-graph.js';
import { activateWorkGraphGoal, configureWorkGraphGoal } from '../work-graph/goal-policy.js';
import { archiveWorkGraph, deleteWorkGraph } from '../work-graph/lifecycle-dismiss.js';
import {
  listWorkGraphCards,
  removeWorkGraphCard,
  transitionWorkGraphCard,
  upsertWorkGraphCard,
} from '../work-graph/plan-cards.js';
import {
  activateWorkGraph,
  addWorkGraphEdge,
  addWorkGraphNode,
  addWorkGraphNodesBatch,
  attachWorkGraphRun,
  createWorkGraph,
  gateResolve,
  getWorkGraph,
  listWorkGraphs,
  pauseWorkGraph,
  proposeWorkGraphStackSplit,
  removeWorkGraphEdge,
  removeWorkGraphNode,
  reorderWorkGraphLane,
  retryWorkGraph,
  schedulerTick,
  updateWorkGraphNode,
  upsertWorkGraphEdge,
  workGraphRecordOriginator,
} from '../work-graph/store.js';

export const workGraphCreate = (params: WorkGraphCreateParams) =>
  createWorkGraph(params, currentSessionOriginator());
export const workGraphGet = (params: WorkGraphGetParams, includeCardBodies = true) =>
  getWorkGraph(params, includeCardBodies);
export const workGraphList = (params: WorkGraphListRpcParams = {}) => listWorkGraphs(params);
export const workGraphAddNode = (params: WorkGraphAddNodeParams) =>
  addWorkGraphNode(params, currentSessionOriginator());
export const workGraphAddNodesBatch = (params: WorkGraphAddNodesBatchParams) =>
  addWorkGraphNodesBatch(params, currentSessionOriginator());
export const workGraphAddEdge = (params: WorkGraphAddEdgeParams) =>
  addWorkGraphEdge(params, currentSessionOriginator());
export const workGraphUpsertEdge = (params: WorkGraphUpsertEdgeParams) =>
  upsertWorkGraphEdge(params, currentSessionOriginator());
export const workGraphRemoveNode = (params: WorkGraphRemoveNodeParams) =>
  removeWorkGraphNode(params, currentSessionOriginator());
export const workGraphRemoveEdge = (params: WorkGraphRemoveEdgeParams) =>
  removeWorkGraphEdge(params, currentSessionOriginator());
export const workGraphReorderLane = (params: WorkGraphReorderLaneParams) =>
  reorderWorkGraphLane(params, currentSessionOriginator());
export const workGraphUpdateNode = async (params: WorkGraphUpdateNodeParams) => {
  const previous = workGraphRecordOriginator(params.graphId);
  const originator = currentSessionOriginator();
  const result = await updateWorkGraphNode(params, originator);
  const authorshipNotice = workAuthorshipNotice(previous, originator);
  return { ...result, ...(authorshipNotice ? { authorshipNotice } : {}) };
};
export const workGraphActivate = (params: WorkGraphActivateParams) =>
  activateWorkGraph(params, currentSessionOriginator());
export const workGraphPause = (params: WorkGraphPauseParams) =>
  pauseWorkGraph(params, currentSessionOriginator());
export const workGraphRetry = (params: WorkGraphRetryParams) =>
  retryWorkGraph(params, currentSessionOriginator());
export const workGraphAttachRun = (params: WorkGraphAttachRunParams) => attachWorkGraphRun(params);
export const workGraphGateResolve = (params: WorkGraphGateResolveParams) =>
  gateResolve(params, currentSessionOriginator());
// The RPC is the operator's `farmslot graph tick`; run events tick internally.
export const workGraphSchedulerTick = (params: WorkGraphSchedulerTickParams = {}) =>
  schedulerTick({ ...params, operator: true });
export const workGraphProposeStackSplit = (params: WorkGraphProposeStackSplitParams) =>
  proposeWorkGraphStackSplit(params);
export const workGraphGoalConfigure = (params: WorkGraphGoalConfigureParams) =>
  configureWorkGraphGoal(params, currentSessionOriginator());
export const workGraphGoalActivate = (params: WorkGraphGoalActivateParams) =>
  activateWorkGraphGoal(params, currentSessionOriginator());
export const workGraphArchive = (params: WorkGraphArchiveParams) =>
  archiveWorkGraph(params, currentSessionOriginator());
export const workGraphDelete = (params: WorkGraphDeleteParams) =>
  deleteWorkGraph(params, currentSessionOriginator());
export const workGraphClone = (params: WorkGraphCloneParams) =>
  cloneWorkGraph(params, currentSessionOriginator());
export const workGraphCardUpsert = (params: WorkGraphCardUpsertParams) =>
  upsertWorkGraphCard(params);
export const workGraphCardRemove = (params: WorkGraphCardRemoveParams) =>
  removeWorkGraphCard(params);
export const workGraphCardList = (params: WorkGraphCardListParams) => listWorkGraphCards(params);
export const workGraphCardTransition = (params: WorkGraphCardTransitionParams) =>
  transitionWorkGraphCard(params);
