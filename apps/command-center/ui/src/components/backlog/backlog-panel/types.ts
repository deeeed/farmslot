import type { ReactiveControllerHost } from 'lit';

import type {
  BacklogItem,
  BacklogLaunchSlotPolicy,
  BacklogListResult,
  BacklogRefinementSessionGetResult,
  BacklogSourceKind,
  BacklogSpecGetResult,
  BacklogStatus,
  ConfigProjectsResult,
  ConfigTemplateOptionsResult,
  FlowType,
  ProjectConfig,
  ResourcePostureWaitPolicy,
  ReviewMode,
  ReviewPolicy,
  ReviewRequestContext,
  ReviewSequence,
  Run,
  RunListRow,
  SafetyTier,
  SlotStatus,
  TaskTemplateSelection,
  WorkerTemplateOption,
  WorkGraphListResult,
  WorkGraphProjection,
} from '@farmslot/protocol';
import { BACKLOG_SOURCE_KINDS } from '@farmslot/protocol';
import { defaultModelForRunner, type ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import type { GlobalFilters } from '../../../state.js';
import { visibleReviewDispatchCatalog } from '../../../utils/runner-visible-models.js';
import type { ConfirmActionTimer } from '../../shared/confirm-action-model.js';
import type { DispatchConfigEditorControls } from '../../shared/dispatch-config-editor.js';
import type { RefinementTransportHost } from '../../shared/refinement-session.js';
import type { ResourceQueryController } from '../../shared/resource-query-controller.js';
import type { WorkInventoryColumnDef } from '../../shared/work-inventory-table.js';
import {
  BACKLOG_SORT_KEYS,
  type BacklogSortDirection,
  type BacklogSortKey,
} from '../backlog-panel-model.js';

export const FLOWS: FlowType[] = ['fix-bug', 'dev', 'review-pr', 'pr-complete', 'update-branch'];
export const SOURCES: BacklogSourceKind[] = [...BACKLOG_SOURCE_KINDS];
export const SAFETY_TIERS: SafetyTier[] = ['sandboxed', 'full-auto', 'dangerous'];
export const BACKLOG_PROJECT_PARAM = 'backlogProject';
export const BACKLOG_STATUS_PARAM = 'backlogStatus';
export const BACKLOG_SLOT_SELECTOR_PARAM = 'slotSelector';
export const BACKLOG_ITEM_PARAM = 'item';
export const BACKLOG_MODE_PARAM = 'mode';
export const BACKLOG_CREATE_PARAM = 'create';
export const BACKLOG_DISPATCH_CONFIG_PARAM = 'dispatchConfig';
export const BACKLOG_SPEC_PARAM = 'spec';
export const BACKLOG_SORT_PARAM = 'sort';
export const BACKLOG_SORT_DIRECTION_PARAM = 'direction';
export const BACKLOG_RUNNER_PICKER_PARAM = 'runnerPicker';

export const BACKLOG_INVENTORY_COLUMNS: WorkInventoryColumnDef<BacklogSortKey>[] = [
  { key: 'status', label: 'Status', width: '92px', testId: 'backlog-sort-status' },
  { key: 'flow', label: 'Flow', width: '58px', testId: 'backlog-sort-flow' },
  {
    key: 'project',
    label: 'Project',
    width: 'minmax(130px, 180px)',
    testId: 'backlog-sort-project',
  },
  { key: 'ref', label: 'Ref', width: '112px', testId: 'backlog-sort-ref' },
  { key: 'title', label: 'Title', width: 'minmax(220px, 1fr)', testId: 'backlog-sort-title' },
  {
    key: 'activity',
    label: 'Active run / slot',
    width: '210px',
    testId: 'backlog-sort-activity',
  },
  { key: 'updated', label: 'Updated', width: '86px', testId: 'backlog-sort-updated' },
];

export const BACKLOG_SORT_URL = {
  sortParam: BACKLOG_SORT_PARAM,
  directionParam: BACKLOG_SORT_DIRECTION_PARAM,
  validKeys: BACKLOG_SORT_KEYS,
  defaultKey: 'activity' as const,
  defaultDirection: 'desc' as const,
};

export const NEW_PLAN_KEY = '__new__';
export const AUTO_DISPATCH_TOOLTIP =
  'Auto-dispatch enqueues ready backlog items only when the item has auto-dispatch enabled, the project allows it, and explicit allowed slots are set.';

export const BACKLOG_DISPATCH_CONFIG_CONTROLS: DispatchConfigEditorControls = {
  template: true,
  runnerModelEffort: true,
  prepareProfile: true,
  interactiveProfile: true,
  publicationReviews: true,
  explicitModeFallback: true,
  // ADR-054: backlog dispatch settings are the surface that persists waitPolicy.
  waitPolicy: true,
};

export const LAUNCH_CANDIDATE_CONTROLS: DispatchConfigEditorControls = {
  runnerModelEffort: true,
  template: false,
  prepareProfile: false,
  interactiveProfile: false,
  publicationReviews: false,
  explicitModeFallback: false,
  waitPolicy: false,
};

export type DraftSlotPolicyKind = BacklogLaunchSlotPolicy['kind'];
export type BacklogDetailMode = 'view' | 'edit';
export type BacklogSpecViewerMode = 'markdown' | 'raw';

export interface DraftLaunchCandidate {
  id: string;
  role: 'baseline' | 'comparison';
  runner: string;
  model: string;
  effort: string;
  variant: string;
  slotPolicyKind: DraftSlotPolicyKind;
  slotsText: string;
}

export interface DraftLaunchPlan {
  enabled: boolean;
  planId: string;
  candidates: DraftLaunchCandidate[];
}

export interface BacklogMetadataDraft {
  project: string;
  title: string;
  sourceKind: BacklogSourceKind;
  sourceRef: string;
  flowType: FlowType;
  notes: string;
  tags: string;
  priority: string;
  autoDispatch: boolean;
}

export interface BacklogDispatchDraft {
  runner: string;
  model: string;
  effort: string;
  taskTemplate: TaskTemplateSelection | null;
  prepareProfile: string;
  mode: 'interactive' | 'autonomous' | '';
  devInteractiveProfile: 'lightweight' | 'reviewed' | '';
  reviewPolicy?: ReviewPolicy;
  reviewSequence: ReviewSequence;
  reviewMode?: ReviewMode;
  reviewContext?: ReviewRequestContext;
  reviewSequenceContext?: ReviewRequestContext;
  waitPolicy: ResourcePostureWaitPolicy | '';
}

export interface LaunchSlotSelectorState {
  key: string;
  index: number;
}

export function metadataDraftFromItem(item: BacklogItem): BacklogMetadataDraft {
  return {
    project: item.project,
    title: item.title,
    sourceKind: item.sourceKind,
    sourceRef: item.sourceRef,
    flowType: item.flowType,
    notes: item.notes ?? '',
    tags: (item.tags ?? []).join(', '),
    priority: String(item.priority),
    autoDispatch: item.autoDispatch === true,
  };
}

export function defaultDispatchDraft(): BacklogDispatchDraft {
  return {
    runner: '',
    model: '',
    effort: '',
    taskTemplate: null,
    prepareProfile: '',
    mode: '',
    devInteractiveProfile: '',
    reviewSequence: [],
    waitPolicy: '',
  };
}

export function priorityFromInput(value: string): number {
  const priority = Number(value);
  return Number.isFinite(priority) && priority > 0 ? priority : 10;
}

export function slotsText(item: BacklogItem): string {
  const slots = item.allowedSlots ?? [];
  if (slots.length === 0) return 'Any eligible slot';
  if (slots.length === 1) return slots[0];
  return `${slots.length} slots`;
}

export function defaultCandidate(
  role: DraftLaunchCandidate['role'],
  index: number,
): DraftLaunchCandidate {
  const runner = role === 'baseline' ? 'claude' : index % 2 === 0 ? 'claude' : 'codex';
  const model =
    role === 'baseline'
      ? 'opus'
      : (defaultModelForRunner(runner, visibleReviewDispatchCatalog()) ?? '');
  return {
    id: role === 'baseline' ? 'baseline' : `comparison-${index}`,
    role,
    runner,
    model,
    effort: '',
    variant: role === 'comparison' ? `${runner}-${model.replace(/[^a-z0-9]+/gi, '-')}` : '',
    slotPolicyKind: role === 'baseline' ? 'exact' : 'spread',
    slotsText: '',
  };
}

export function defaultLaunchPlanDraft(): DraftLaunchPlan {
  return {
    enabled: false,
    planId: `lp_${crypto.randomUUID()}`,
    candidates: [defaultCandidate('baseline', 0), defaultCandidate('comparison', 1)],
  };
}

export function splitSlots(value: string): string[] {
  return value
    .split(',')
    .map((slot) => slot.trim())
    .filter(Boolean);
}

export function specMarkdownBody(content: string): string {
  return content.replace(/^---\n[\s\S]*?\n---\n?/, '').trim();
}

export interface BacklogPanelHost extends ReactiveControllerHost, RefinementTransportHost {
  items: BacklogItem[] | null;
  slots: SlotStatus[] | null;
  demoRuns: Run[] | null;
  defaultWaitPolicy: ResourcePostureWaitPolicy | '';
  _items: BacklogItem[];
  _slots: SlotStatus[];
  _runs: RunListRow[];
  _workGraphs: WorkGraphProjection[];
  _globalFilters: GlobalFilters;
  _project: string;
  _statuses: ReadonlySet<BacklogStatus>;
  _sortKey: BacklogSortKey;
  _sortDirection: BacklogSortDirection;
  _busy: string;
  _error: string;
  _message: string;
  _draftProject: string;
  _draftTitle: string;
  _draftSourceKind: BacklogSourceKind;
  _draftSourceRef: string;
  _draftFlow: FlowType;
  _draftNotes: string;
  _draftTags: string;
  _draftPriority: string;
  _draftAllowedSlots: string[];
  _draftAutoDispatch: boolean;
  _draftDispatch: BacklogDispatchDraft;
  _createPanelOpen: boolean;
  _selectedItemId: string;
  _selectedItemMode: BacklogDetailMode;
  _narrowViewport: boolean;
  _forceInventoryList: boolean;
  _slotSelectorOpen: boolean;
  _dispatchConfigOpen: boolean;
  _specViewerOpen: boolean;
  _specViewerMode: BacklogSpecViewerMode;
  _specLoadingItemId: string;
  _specContents: Record<string, BacklogSpecGetResult>;
  _specErrors: Record<string, string>;
  readonly _specForceReloadPending: Set<string>;
  _dispatchConfigBusy: string;
  _dispatchConfigError: string;
  _configProjectConfigs: ProjectConfig[];
  readonly configurationProjects: ResourceQueryController<ConfigProjectsResult>;
  readonly configurationTemplates: Map<
    string,
    ResourceQueryController<ConfigTemplateOptionsResult>
  >;
  _configTemplateOptions: Record<string, WorkerTemplateOption[]>;
  _configTemplateOptionsError: Record<string, string>;
  _configTemplateOptionsLoading: Record<string, boolean>;
  _launchSlotSelector: LaunchSlotSelectorState | null;
  _metadataDrafts: Record<string, BacklogMetadataDraft>;
  _launchDrafts: Record<string, DraftLaunchPlan>;
  _pendingConfirm: string | null;
  readonly _refinementPicker: ReviewDispatchViewModel;
  _refineCommand: string;
  _refineSafetyTier: string;
  _refineSafetyCustom: boolean;
  _runnerPickerOpen: boolean;
  _refinementSessionLoading: string;
  _existingRefinementSession: BacklogRefinementSessionGetResult | null;
  readonly _backlogQuery: ResourceQueryController<BacklogListResult>;
  readonly _graphsQuery: ResourceQueryController<WorkGraphListResult>;
  _visibleModelsError: string;
  _activityCacheItems: BacklogItem[] | null;
  _activityCacheRuns: RunListRow[] | null;
  _activityCache: Map<string, RunListRow | undefined>;
  readonly _confirmTimer: ConfirmActionTimer;
  readonly renderRoot: HTMLElement | DocumentFragment;
}
