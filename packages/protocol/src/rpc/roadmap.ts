import type { SafetyTier } from '../contracts/agents.js';
import type { BacklogItem } from '../contracts/backlog.js';
import type { OkResult } from '../contracts/common.js';
import type {
  PlanningContextProjection,
  RoadmapDeliveryProjection,
  RoadmapDeliverySummary,
  RoadmapItem,
  RoadmapItemSaveInput,
  RoadmapItemStage,
} from '../contracts/roadmap.js';
import { DEFAULT_CODEX_MODEL } from '../contracts/runs.js';

import { Methods } from './registry.js';
import type {
  RefinementSessionTransportStatus,
  RefinementTransportParams,
  RefinementTransportResult,
} from './session-transport.js';
import type { TmuxWorkerRef } from './tmux.js';

export const RoadmapMethods = {
  list: Methods.ROADMAP_LIST,
  get: Methods.ROADMAP_GET,
  save: Methods.ROADMAP_SAVE,
  delete: Methods.ROADMAP_DELETE,
  refine: Methods.ROADMAP_REFINE,
  refinementSessionGet: Methods.ROADMAP_REFINEMENT_SESSION_GET,
  promptGet: Methods.ROADMAP_PROMPT_GET,
  promotionDraftList: Methods.ROADMAP_PROMOTION_DRAFT_LIST,
  promotionDraftGet: Methods.ROADMAP_PROMOTION_DRAFT_GET,
  promotionDraftSave: Methods.ROADMAP_PROMOTION_DRAFT_SAVE,
  promote: Methods.ROADMAP_PROMOTE,
} as const;

export const DEFAULT_ROADMAP_REFINEMENT_RUNNER = 'codex';
export const DEFAULT_ROADMAP_REFINEMENT_MODEL = DEFAULT_CODEX_MODEL;

export interface RoadmapListParams {
  project?: string;
  stage?: RoadmapItemStage;
  tags?: string[];
  search?: string;
  includeArchived?: boolean;
}

export interface RoadmapListResult {
  items: RoadmapItem[];
  /**
   * Gateway-derived delivery aggregate, one entry per returned item, in the same
   * order. Additive: older clients ignore it, newer clients never re-derive it
   * from their own paginated run/backlog caches.
   */
  delivery?: RoadmapDeliverySummary[];
}

export interface RoadmapGetParams {
  itemId: string;
}

export interface RoadmapGetResult {
  item: RoadmapItem;
  /** Full implementation lineage: backlog links, run families, PRs, and findings. */
  delivery?: RoadmapDeliveryProjection;
  /** Bounded related-work context sourced from promotion plus WorkGraph relations. */
  planningContext?: PlanningContextProjection;
}

export interface RoadmapSaveParams {
  item: RoadmapItemSaveInput;
  expectedHash?: string;
}

export interface RoadmapSaveResult {
  item: RoadmapItem;
}

export interface RoadmapDeleteParams {
  itemId: string;
  expectedHash?: string;
}
export type RoadmapDeleteResult = OkResult;

export interface RoadmapRefineParams extends RefinementTransportParams {
  itemId: string;
  expectedHash?: string;
  /** Optional runner override for this refinement session. */
  runner?: string;
  /** Optional model override for this refinement session. */
  model?: string;
  effort?: string;
  /** Optional shell command template to run for refinement. Supports {{runner}}, {{model}}, {{prompt_path}}, and {{item_file}}. */
  runnerCommand?: string;
  /** Optional runner safety tier for the refinement launch. Defaults to sandboxed runner behavior. */
  safetyTier?: SafetyTier;
  /** Default false for API safety; true creates or attaches the refinement session. */
  launch?: boolean;
  /** Default true: move rough/refined items into refining when preparing the prompt. */
  markRefining?: boolean;
}

export interface RoadmapRefineResult extends RefinementTransportResult {
  item: RoadmapItem;
  promptPath: string;
  tmuxSession: string;
  tmuxTarget: string;
  tmuxWorker?: TmuxWorkerRef;
  launched: boolean;
  /** True when launch attached to an already-running refinement session. */
  attachedExisting?: boolean;
  attachCommand: string;
  runner?: string;
  model?: string;
  effort?: string;
  runnerCommand?: string;
  safetyTier?: SafetyTier;
}

export interface RoadmapRefinementSessionGetParams {
  itemId: string;
}

export interface RoadmapRefinementSessionGetResult extends RefinementSessionTransportStatus {
  itemId: string;
  tmuxSession: string;
  tmuxTarget: string;
  exists: boolean;
  tmuxWorker?: TmuxWorkerRef;
  attachCommand: string;
}

export interface RoadmapPromptGetParams {
  path: string;
}

export interface RoadmapPromptGetResult {
  path: string;
  absolutePath: string;
  content: string;
}

export interface RoadmapPromotionDraftListParams {
  itemId: string;
}

export interface RoadmapPromotionDraftSummary {
  path: string;
  filename: string;
  absolutePath: string;
  contentHash: string;
}

export interface RoadmapPromotionDraftListResult {
  drafts: RoadmapPromotionDraftSummary[];
}

export interface RoadmapPromotionDraftGetParams {
  path: string;
}

export interface RoadmapPromotionDraftGetResult extends RoadmapPromotionDraftSummary {
  content: string;
}

export interface RoadmapPromotionDraftSaveParams {
  path: string;
  content: string;
  expectedHash?: string;
}

export type RoadmapPromotionDraftSaveResult = RoadmapPromotionDraftGetResult;

export interface RoadmapPromoteSpecInput {
  project?: string;
  title: string;
  body: string;
  flowType?: BacklogItem['flowType'];
  tags?: string[];
  priority?: number;
  allowedSlots?: string[];
  autoDispatch?: boolean;
}

export interface RoadmapPromoteParams {
  itemId: string;
  expectedHash?: string;
  specs: RoadmapPromoteSpecInput[];
}

export interface RoadmapPromoteResult {
  roadmapItem: RoadmapItem;
  backlogItems: BacklogItem[];
  specPaths: string[];
}
