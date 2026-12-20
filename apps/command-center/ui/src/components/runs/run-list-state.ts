import { LitElement } from 'lit';
import { state } from 'lit/decorators.js';

import type {
  FleetStatus,
  FlowType,
  PRStatus,
  QueueItem,
  RunCleanupResult,
  RunFamilyReadinessSummary,
  RunListLaneFilter,
  RunListResult,
  RunListRow,
  RunStatus,
  TaskProgressSummary,
} from '@farmslot/protocol';
import { normalizeRunTags } from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';

import type { GlobalFilters } from '../../state.js';
import { parseRunsHashState, writeRunsHashState } from '../../state.js';
import { resourcePresentationChanged } from '../../utils/resource-presentation.js';
import { isRunInventoryHash } from '../../utils/run-inventory-hash.js';

export type TabFilter = 'active' | 'history' | 'all';
export type StatusFilter = RunStatus | 'all';
/** A run lane, or `product`: every lane except the eval/comparison lane. */
export type RunLaneFilter = RunListLaneFilter | '';
export type SortOption =
  | 'newest'
  | 'oldest'
  | 'project'
  | 'project-desc'
  | 'flow'
  | 'flow-desc'
  | 'status'
  | 'status-desc'
  | 'ref'
  | 'ref-desc'
  | 'slot'
  | 'slot-desc'
  | 'runner'
  | 'runner-desc'
  | 'updated'
  | 'updated-desc'
  | 'duration'
  | 'grade';

export const STATUS_PILLS: { label: string; value: StatusFilter }[] = [
  { label: 'All', value: 'all' },
  { label: 'Done', value: 'done' },
  { label: 'Failed', value: 'failed' },
  { label: 'Cancelled', value: 'cancelled' },
];

export const FLOW_OPTIONS: { label: string; value: FlowType | '' }[] = [
  { label: 'All flows', value: '' },
  { label: 'Bug Fix', value: 'fix-bug' },
  { label: 'Review', value: 'review-pr' },
  { label: 'QA', value: 'qa' },
  { label: 'Dev', value: 'dev' },
  { label: 'PR Complete', value: 'pr-complete' },
];

/** Every lane the filter bar offers as a pill and a URL may select. */
export const LANE_OPTIONS: { label: string; value: RunLaneFilter }[] = [
  { label: 'All', value: '' },
  { label: 'Product', value: 'product' },
  { label: 'Evals', value: 'comparison' },
  { label: 'Production', value: 'production' },
  { label: 'Validation', value: 'validation' },
];

export const SORT_OPTIONS: { label: string; value: SortOption }[] = [
  { label: 'Created (newest)', value: 'newest' },
  { label: 'Created (oldest)', value: 'oldest' },
  { label: 'Project A–Z', value: 'project' },
  { label: 'Project Z–A', value: 'project-desc' },
  { label: 'Flow A–Z', value: 'flow' },
  { label: 'Flow Z–A', value: 'flow-desc' },
  { label: 'Status A–Z', value: 'status' },
  { label: 'Status Z–A', value: 'status-desc' },
  { label: 'Ref A–Z', value: 'ref' },
  { label: 'Ref Z–A', value: 'ref-desc' },
  { label: 'Slot A–Z', value: 'slot' },
  { label: 'Slot Z–A', value: 'slot-desc' },
  { label: 'Runner A–Z', value: 'runner' },
  { label: 'Runner Z–A', value: 'runner-desc' },
  { label: 'Updated (newest)', value: 'updated-desc' },
  { label: 'Updated (oldest)', value: 'updated' },
  { label: 'Duration', value: 'duration' },
  { label: 'Grade', value: 'grade' },
];

const TAB_VALUES: TabFilter[] = ['active', 'history', 'all'];
const STATUS_VALUES: StatusFilter[] = STATUS_PILLS.map((p) => p.value);
const FLOW_VALUES = FLOW_OPTIONS.map((o) => o.value).filter((v): v is FlowType => v !== '');
const LANE_VALUES = LANE_OPTIONS.map((o) => o.value).filter(
  (v): v is Exclude<RunLaneFilter, ''> => v !== '',
);
const SORT_VALUES: SortOption[] = SORT_OPTIONS.map((o) => o.value);

export abstract class RunListState extends LitElement {
  abstract refreshFamilyFilter(): Promise<void>;
  abstract refreshTagFilter(): Promise<void>;

  @state() runs: RunListRow[] = [];
  @state({ hasChanged: resourcePresentationChanged })
  runsObservation: ResourceQueryState<RunListResult> = { status: 'loading' };
  @state() prs: PRStatus[] = [];
  @state() runFamilySummaries: RunFamilyReadinessSummary[] = [];
  @state() queueItems: QueueItem[] = [];
  @state() manageMode = false;
  @state() tab: TabFilter = 'active';
  @state() statusFilter: StatusFilter = 'all';
  @state() flowFilter: FlowType | '' = '';
  @state() laneFilter: RunLaneFilter = '';
  @state() familyFilter = '';
  @state() tagFilter = '';
  @state() tagRuns: RunListRow[] | null = null;
  @state() familyRuns: RunListRow[] | null = null;
  @state() sortBy: SortOption = 'newest';
  @state() searchQuery = '';
  @state() globalFilters: GlobalFilters = { projects: [], machines: [] };
  @state() fleet: FleetStatus | null = null;
  @state() selectedIds = new Set<string>();
  @state() selectedRunId = '';
  @state() narrowViewport = false;
  @state() cleanupPreview: RunCleanupResult | null = null;
  @state() actionInProgress = false;
  @state() archiveErrors = new Map<string, string>();
  @state() hydrating = false;
  @state() bootstrapFailed = false;
  @state() taskProgressByRun = new Map<string, TaskProgressSummary>();
  @state() expandedSupersededFamilies = new Set<string>();
  unsub?: () => void;
  _onHashChange = () => this.restoreHashState();

  restoreHashState() {
    if (!isRunInventoryHash()) return;
    const parsed = parseRunsHashState();
    const familyChanged = (parsed.family ?? '') !== this.familyFilter;
    const tagChanged = (parsed.tag ?? '') !== this.tagFilter;
    this.familyFilter = parsed.family ?? '';
    this.tagFilter = parsed.tag ?? '';
    // Derive allow-lists from the existing OPTION arrays so adding a new
    // FlowType / RunLane / SortOption automatically extends the URL allow-list
    // (and the dropdown), instead of silently dropping unknown values.
    this.tab = TAB_VALUES.includes(parsed.tab as TabFilter)
      ? (parsed.tab as TabFilter)
      : parsed.tag
        ? 'all'
        : 'active';
    this.statusFilter = STATUS_VALUES.includes(parsed.status as StatusFilter)
      ? (parsed.status as StatusFilter)
      : 'all';
    this.flowFilter = FLOW_VALUES.includes(parsed.flow as FlowType)
      ? (parsed.flow as FlowType)
      : '';
    this.laneFilter = LANE_VALUES.find((lane) => lane === parsed.lane) ?? '';
    this.sortBy = SORT_VALUES.includes(parsed.sort as SortOption)
      ? (parsed.sort as SortOption)
      : 'newest';
    this.searchQuery = parsed.q ?? '';
    this.selectedRunId = parsed.run ?? '';
    if (familyChanged) void this.refreshFamilyFilter();
    if (tagChanged) void this.refreshTagFilter();
  }

  setTab(tab: TabFilter) {
    this.tab = tab;
    this.selectedIds = new Set();
    this._persistHashState();
  }

  setLaneFilter(lane: RunLaneFilter) {
    this.laneFilter = lane;
    this._persistHashState();
  }

  setStatusFilter(status: StatusFilter) {
    this.statusFilter = status;
    this._persistHashState();
  }

  /** A tag reaches past active runs, so setting one leaves Active for All. */
  setTagFilter(value: string) {
    const [tag] = normalizeRunTags([value]);
    this.tagFilter = tag ?? '';
    if (this.tagFilter && this.tab === 'active') this.tab = 'all';
    void this.refreshTagFilter();
    this._persistHashState();
  }

  toggleTagFilter(tag: string) {
    this.setTagFilter(this.tagFilter === tag ? '' : tag);
  }

  toggleSupersededPrepareFamily(familyKey: string) {
    const next = new Set(this.expandedSupersededFamilies ?? []);
    if (next.has(familyKey)) next.delete(familyKey);
    else next.add(familyKey);
    this.expandedSupersededFamilies = next;
  }

  clearFamilyFilter() {
    this.familyFilter = '';
    this.familyRuns = null;
    void this.refreshFamilyFilter();
    this._persistHashState();
  }

  /** Resets every filter in one step; keeps the Active/All view and the sort. */
  clearFilters() {
    if (this.tab === 'history') this.tab = 'all';
    this.laneFilter = '';
    this.statusFilter = 'all';
    this.flowFilter = '';
    this.searchQuery = '';
    this.familyFilter = '';
    this.familyRuns = null;
    void this.refreshFamilyFilter();
    this.setTagFilter('');
  }

  _persistHashState(historyMode: 'replace' | 'push' = 'replace') {
    writeRunsHashState(
      {
        run: this.selectedRunId || '',
        // A tag with no tab opens All, so an Active view with a tag names its tab.
        tab: this.tab !== 'active' || this.tagFilter ? this.tab : '',
        status: this.statusFilter !== 'all' ? this.statusFilter : '',
        flow: this.flowFilter || '',
        lane: this.laneFilter || '',
        sort: this.sortBy !== 'newest' ? this.sortBy : '',
        q: this.searchQuery || '',
        tag: this.tagFilter || '',
        family: this.familyFilter || '',
      },
      historyMode,
    );
  }
}
