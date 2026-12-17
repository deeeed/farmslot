import type { ReactiveControllerHost } from 'lit';

import type {
  BacklogItem,
  RoadmapDeliveryFilter,
  RoadmapDeliveryProjection,
  RoadmapDeliverySummary,
  RoadmapGetResult,
  RoadmapItem,
  RoadmapItemStage,
  RoadmapListResult,
  RoadmapRefinementSessionGetResult,
  SafetyTier,
  SlotStatus,
  WorkGraphProjection,
} from '@farmslot/protocol';
import {
  DEFAULT_ROADMAP_REFINEMENT_MODEL,
  DEFAULT_ROADMAP_REFINEMENT_RUNNER,
  ROADMAP_ITEM_STAGES,
} from '@farmslot/protocol';
import { ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import type { GlobalFilters } from '../../../state.js';
import type { RefinementTransportHost } from '../../shared/refinement-session.js';
import type { ResourceQueryController } from '../../shared/resource-query-controller.js';
import type { WorkInventoryColumnDef } from '../../shared/work-inventory-table.js';
import type {
  PromotionDraft,
  PromotionDraftAttachment,
  RoadmapSortDirection,
  RoadmapSortKey,
} from '../roadmap-panel-model.js';

export const STAGES: Array<RoadmapItemStage | 'all'> = ['all', ...ROADMAP_ITEM_STAGES];
export const CUSTOM_PROJECT = '__custom__';
export const DEFAULT_REFINEMENT_CHOICE = '__default__';
export const SAFETY_TIERS: SafetyTier[] = ['sandboxed', 'full-auto', 'dangerous'];
export const ROADMAP_ITEM_PARAM = 'item';
export const ROADMAP_MODE_PARAM = 'mode';
export const ROADMAP_RUNNER_PICKER_PARAM = 'runnerPicker';
export const ROADMAP_PROMOTE_PARAM = 'promote';
export const ROADMAP_DRAFT_PARAM = 'draft';
export const ROADMAP_DRAFT_MODE_PARAM = 'draftMode';
export const ROADMAP_SORT_PARAM = 'sort';
export const ROADMAP_SORT_DIRECTION_PARAM = 'direction';

export const ROADMAP_SORT_KEYS: RoadmapSortKey[] = [
  'stage',
  'project',
  'id',
  'title',
  'promotion',
  'updated',
];

export const ROADMAP_INVENTORY_COLUMNS: WorkInventoryColumnDef<RoadmapSortKey>[] = [
  { key: 'stage', label: 'Stage', width: '84px', testId: 'roadmap-sort-stage' },
  {
    key: 'project',
    label: 'Project',
    width: 'minmax(110px, 160px)',
    testId: 'roadmap-sort-project',
  },
  { key: 'id', label: 'ID', width: '118px', testId: 'roadmap-sort-id' },
  { key: 'title', label: 'Title', width: 'minmax(260px, 1fr)', testId: 'roadmap-sort-title' },
  { key: 'promotion', label: 'Backlog', width: '112px', testId: 'roadmap-sort-promotion' },
  { key: 'updated', label: 'Updated', width: '86px', testId: 'roadmap-sort-updated' },
];

export const ROADMAP_SORT_URL = {
  sortParam: ROADMAP_SORT_PARAM,
  directionParam: ROADMAP_SORT_DIRECTION_PARAM,
  validKeys: ROADMAP_SORT_KEYS,
  defaultKey: 'updated' as const,
  defaultDirection: 'desc' as const,
};

export type RoadmapEditorMode = 'view' | 'edit';
export type PromptViewerMode = 'raw' | 'markdown';
export type PromotionDraftModalMode = 'view' | 'edit';

export const DEFAULT_REFINED_BODY = [
  '## Problem',
  '',
  '',
  '## Proposed Solution',
  '',
  '',
  '## Non-goals',
  '',
  '',
  '## Risks',
  '',
  '',
  '## Dispatch Notes',
  '',
  '',
  '## Acceptance Criteria',
  '',
  '- ',
].join('\n');

export interface PromptPreview {
  absolutePath: string;
  content: string;
}

export interface PromotionDraftAttachmentState extends PromotionDraftAttachment {
  contentHash?: string;
}

export interface PendingSelection {
  itemId: string;
  generation: number;
  fileHash?: string;
}

export function isRoadmapRoute(route: string, params?: URLSearchParams): boolean {
  if (route === 'roadmap' || route === 'dev/roadmap') return true;
  return route === 'plan' && params?.get('tab') === 'ideas';
}

export function createRefinementPicker(): ReviewDispatchViewModel {
  return new ReviewDispatchViewModel({
    context: {
      allowedActions: ['dispatch'],
      defaults: {
        runner: DEFAULT_ROADMAP_REFINEMENT_RUNNER,
        model: DEFAULT_ROADMAP_REFINEMENT_MODEL,
      },
    },
  });
}

export interface RoadmapPanelHost extends ReactiveControllerHost, RefinementTransportHost {
  items: RoadmapItem[] | null;
  slots: SlotStatus[] | null;
  delivery: RoadmapDeliveryProjection[] | null;
  _deliverySummaries: RoadmapDeliverySummary[];
  _listGeneration: number;
  _selectionGeneration: number;
  _pendingSelection?: PendingSelection;
  readonly _listQuery: ResourceQueryController<RoadmapListResult>;
  readonly _detailQuery: ResourceQueryController<RoadmapGetResult>;
  readonly _deliveredQueries: Map<string, ResourceQueryController<RoadmapGetResult>>;
  _deliveryDetailLoading: boolean;
  _deliveryDetail: RoadmapDeliveryProjection | null;
  _allItems: RoadmapItem[];
  _slots: SlotStatus[];
  _backlogItems: BacklogItem[];
  _workGraphs: WorkGraphProjection[];
  _globalFilters: GlobalFilters;
  _selectedId: string;
  _selectionDismissed: boolean;
  _narrowViewport: boolean;
  _forceInventoryList: boolean;
  _createPanelOpen: boolean;
  _filterProject: string;
  _filterStage: RoadmapItemStage | 'all';
  _filterDelivery: RoadmapDeliveryFilter;
  _deliveredExpanded: boolean;
  _deliveredDetails: RoadmapDeliveryProjection[];
  _deliveredLoading: boolean;
  _filterTags: string;
  _filterSearch: string;
  _includeArchived: boolean;
  _sortKey: RoadmapSortKey;
  _sortDirection: RoadmapSortDirection;
  _busy: string;
  _error: string;
  _message: string;
  _editorMode: RoadmapEditorMode;
  _newTitle: string;
  _newProject: string;
  _newTargetProjects: string[];
  _newTargetProjectsTouched: boolean;
  _newTags: string;
  _newBody: string;
  _editTitle: string;
  _editProject: string;
  _editTargetProjects: string[];
  _editStage: RoadmapItemStage;
  _editTags: string;
  _editBody: string;
  _editHash: string;
  _refinementPicker: ReviewDispatchViewModel;
  _refineCommand: string;
  _refineSafetyTier: string;
  _runnerPickerOpen: boolean;
  _refinementSessionLoading: string;
  _existingRefinementSession: RoadmapRefinementSessionGetResult | null;
  _promotionOpen: boolean;
  _promptPreviews: Record<string, PromptPreview>;
  _promptPreviewLoading: string;
  _promptViewerPath: string;
  _promptViewerMode: PromptViewerMode;
  _promotionAttachmentViewer: PromotionDraftAttachment | null;
  _promotionDraftModalIndex: number;
  _promotionDraftModalMode: PromotionDraftModalMode;
  _promotionDraftAttachments: PromotionDraftAttachmentState[];
  _promotionDraftAttachmentLoading: string;
  _promotionDrafts: PromotionDraft[];
  _visibleModelsError: string;
  readonly renderRoot: HTMLElement | DocumentFragment;
}
