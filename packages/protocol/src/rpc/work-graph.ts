import type { OkResult } from '../contracts/index.js';
import type { Run } from '../contracts/runs.js';
import type {
  GraphGateResolution,
  WorkEdge,
  WorkGraphAddEdgeInput,
  WorkGraphAddNodeInput,
  WorkGraphAddNodesBatchInput,
  WorkGraphCard,
  WorkGraphCardListInput,
  WorkGraphCardRemoveInput,
  WorkGraphCardTransitionInput,
  WorkGraphCardUpsertInput,
  WorkGraphCreateInput,
  WorkGraphDismissInput,
  WorkGraphDismissOutcome,
  WorkGraphListParams,
  WorkGraphProjection,
  WorkGraphProposeStackSplitInput,
  WorkGraphRemoveEdgeInput,
  WorkGraphReorderLaneInput,
  WorkGraphStackSplitProposal,
  WorkGraphUpdateNodeInput,
  WorkGraphUpsertEdgeInput,
} from '../contracts/work-graph.js';
import type { WorkGraphCloneInput, WorkGraphCloneNotice } from '../contracts/work-graph-editing.js';
import type {
  WorkGraphGoalActivateInput,
  WorkGraphGoalConfigureInput,
} from '../contracts/work-graph-goal.js';

import { Methods } from './registry.js';

export const WorkGraphMethods = {
  create: Methods.WORK_GRAPH_CREATE,
  get: Methods.WORK_GRAPH_GET,
  list: Methods.WORK_GRAPH_LIST,
  addNode: Methods.WORK_GRAPH_ADD_NODE,
  addNodesBatch: Methods.WORK_GRAPH_ADD_NODES_BATCH,
  addEdge: Methods.WORK_GRAPH_ADD_EDGE,
  upsertEdge: Methods.WORK_GRAPH_UPSERT_EDGE,
  removeNode: Methods.WORK_GRAPH_REMOVE_NODE,
  removeEdge: Methods.WORK_GRAPH_REMOVE_EDGE,
  reorderLane: Methods.WORK_GRAPH_REORDER_LANE,
  updateNode: Methods.WORK_GRAPH_UPDATE_NODE,
  activate: Methods.WORK_GRAPH_ACTIVATE,
  pause: Methods.WORK_GRAPH_PAUSE,
  retry: Methods.WORK_GRAPH_RETRY,
  attachRun: Methods.WORK_GRAPH_ATTACH_RUN,
  gateResolve: Methods.WORK_GRAPH_GATE_RESOLVE,
  schedulerTick: Methods.WORK_GRAPH_SCHEDULER_TICK,
  proposeStackSplit: Methods.WORK_GRAPH_PROPOSE_STACK_SPLIT,
  goalConfigure: Methods.WORK_GRAPH_GOAL_CONFIGURE,
  goalActivate: Methods.WORK_GRAPH_GOAL_ACTIVATE,
  archive: Methods.WORK_GRAPH_ARCHIVE,
  delete: Methods.WORK_GRAPH_DELETE,
  clone: Methods.WORK_GRAPH_CLONE,
  cardUpsert: Methods.WORK_GRAPH_CARD_UPSERT,
  cardRemove: Methods.WORK_GRAPH_CARD_REMOVE,
  cardList: Methods.WORK_GRAPH_CARD_LIST,
  cardTransition: Methods.WORK_GRAPH_CARD_TRANSITION,
} as const;

export interface WorkGraphCreateParams extends WorkGraphCreateInput {}
export interface WorkGraphCreateResult {
  graph: WorkGraphProjection;
}

export interface WorkGraphGetParams {
  graphId: string;
}
export interface WorkGraphGetResult {
  graph: WorkGraphProjection;
}

export interface WorkGraphListResult {
  graphs: WorkGraphProjection[];
}
export interface WorkGraphListRpcParams extends WorkGraphListParams {}

export interface WorkGraphAddNodeParams extends WorkGraphAddNodeInput {}
export interface WorkGraphAddNodeResult {
  graph: WorkGraphProjection;
}

export interface WorkGraphAddNodesBatchParams extends WorkGraphAddNodesBatchInput {}
export interface WorkGraphAddNodesBatchResult {
  graph: WorkGraphProjection;
  createdNodeIds: string[];
}

export interface WorkGraphAddEdgeParams extends WorkGraphAddEdgeInput {}
export interface WorkGraphAddEdgeResult {
  graph: WorkGraphProjection;
}

export interface WorkGraphUpsertEdgeParams extends WorkGraphUpsertEdgeInput {}
export interface WorkGraphUpsertEdgeResult {
  graph: WorkGraphProjection;
  edge: WorkEdge;
  created: boolean;
}

export interface WorkGraphRemoveNodeParams {
  graphId: string;
  nodeId: string;
}
export interface WorkGraphRemoveNodeResult {
  graph: WorkGraphProjection;
}

export interface WorkGraphRemoveEdgeParams extends WorkGraphRemoveEdgeInput {}
export interface WorkGraphRemoveEdgeResult {
  graph: WorkGraphProjection;
}

export interface WorkGraphReorderLaneParams extends WorkGraphReorderLaneInput {}
export interface WorkGraphReorderLaneResult {
  graph: WorkGraphProjection;
  slotId: string | null;
  orderedNodeIds: string[];
}

export interface WorkGraphUpdateNodeParams extends WorkGraphUpdateNodeInput {}
export interface WorkGraphUpdateNodeResult {
  graph: WorkGraphProjection;
  /** Present when this session took authorship from a different principal. */
  authorshipNotice?: string;
}

export interface WorkGraphActivateParams {
  graphId: string;
}
export interface WorkGraphActivateResult {
  graph: WorkGraphProjection;
}

export interface WorkGraphPauseParams {
  graphId: string;
}
export interface WorkGraphPauseResult {
  graph: WorkGraphProjection;
}

export interface WorkGraphRetryParams {
  graphId: string;
  reason: string;
}
export interface WorkGraphRetryResult {
  graph: WorkGraphProjection;
}

export interface WorkGraphAttachRunParams {
  graphId: string;
  nodeId: string;
  runId: string;
  expectedHeadSha: string;
}
export interface WorkGraphAttachRunResult {
  graph: WorkGraphProjection;
  run: Run;
  publicationRefreshRequired: boolean;
}

export interface WorkGraphGateResolveParams extends Omit<GraphGateResolution, 'resolvedAt'> {}
export interface WorkGraphGateResolveResult {
  graph: WorkGraphProjection;
}

export interface WorkGraphSchedulerTickParams {
  graphId?: string;
  /**
   * Operator-initiated Dispatch: enqueue ready nodes even when the linked
   * backlog item has autoDispatch disabled. Background/reconcile ticks omit
   * this so auto-dispatch opt-out still holds.
   */
  forceEnqueue?: boolean;
}
export interface WorkGraphSchedulerTickResult extends OkResult {
  graphs: WorkGraphProjection[];
}

export interface WorkGraphProposeStackSplitParams extends WorkGraphProposeStackSplitInput {}
export interface WorkGraphProposeStackSplitResult {
  proposal: WorkGraphStackSplitProposal;
  /** Always true: stack split proposal is a pure preview until explicitly applied. */
  dryRun: true;
}

export interface WorkGraphGoalConfigureParams extends WorkGraphGoalConfigureInput {}
export interface WorkGraphGoalConfigureResult {
  graph: WorkGraphProjection;
  /** Digest the operator must approve to activate this draft. */
  policyDigest: string;
  /** True when this change expanded an active goal, which returned it to `draft`. */
  requiresApproval: boolean;
}

export interface WorkGraphGoalActivateParams extends WorkGraphGoalActivateInput {}
export interface WorkGraphGoalActivateResult {
  graph: WorkGraphProjection;
}

export interface WorkGraphArchiveParams extends WorkGraphDismissInput {}
export interface WorkGraphArchiveResult extends WorkGraphDismissOutcome {
  status: 'archived';
}

export interface WorkGraphDeleteParams extends WorkGraphDismissInput {}
export interface WorkGraphDeleteResult extends WorkGraphDismissOutcome {
  status: 'deleted';
}

export interface WorkGraphCloneParams extends WorkGraphCloneInput {}
export interface WorkGraphCloneResult {
  graph: WorkGraphProjection;
  sourceGraphId: string;
  /** Steps that were skipped or copied with a change the operator should know about. */
  notices: WorkGraphCloneNotice[];
}

export interface WorkGraphCardUpsertParams extends WorkGraphCardUpsertInput {}
export interface WorkGraphCardUpsertResult {
  graph: WorkGraphProjection;
  card: WorkGraphCard;
  created: boolean;
}

export interface WorkGraphCardRemoveParams extends WorkGraphCardRemoveInput {}
export interface WorkGraphCardRemoveResult {
  graph: WorkGraphProjection;
  removedCardId: string;
}

export interface WorkGraphCardListParams extends WorkGraphCardListInput {}
export interface WorkGraphCardListResult {
  graphId: string;
  cards: WorkGraphCard[];
}

export interface WorkGraphCardTransitionParams extends WorkGraphCardTransitionInput {}
export interface WorkGraphCardTransitionResult {
  graph: WorkGraphProjection;
  card: WorkGraphCard;
}
