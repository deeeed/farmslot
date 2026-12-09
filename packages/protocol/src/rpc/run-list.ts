import type {
  FlowType,
  RunFamilyReadinessSummary,
  RunLane,
  RunListSummaryMeta,
  RunProjectAnalyticsSummary,
  RunStatus,
} from '../contracts/index.js';
import type { RunListRow, RunListViewMode } from '../runs/list-row.js';

export interface RunListParams {
  status?: RunStatus;
  active?: boolean;
  limit?: number;
  flowType?: FlowType;
  project?: string;
  prNumber?: number;
  familyId?: string;
  lane?: RunLane;
  variant?: string | null;
  outcome?: string;
  dateFrom?: string;
  dateTo?: string;
  search?: string;
  tags?: string[];
  sort?: 'newest' | 'oldest' | 'duration' | 'grade';
  /** Include page-scoped, metadata-only family readiness summaries for the returned runs. */
  includeFamilySummaries?: boolean;
  /** Include page-scoped, metadata-only per-project analytics summaries for the returned runs. */
  includeProjectAnalytics?: boolean;
  /**
   * Version list: every live run's `{ id, version }`, plus totals and summaries, ignoring every
   * filter, `limit`, `sort` and `ids`. Archived runs are excluded. Summary flags still apply,
   * computed over every live run.
   */
  versions?: true;
  /**
   * Catch-up page: these runs' rows in the order asked, skipping ids with no live run, up to 2 MB
   * of UTF-8 JSON (384 KB when `view: 'summary'`). The first row is always served. Other filters,
   * `limit` and `sort` are ignored.
   */
  ids?: string[];
  /**
   * Projection depth: `'full'` (default) serves standard `RunListRow` items; `'summary'` serves
   * ultra-compact `RunListRow` summaries shedding detail-only prose, resolved decision bodies,
   * and arbitrary step outputs while preserving every list-surface field.
   */
  view?: RunListViewMode;
}

/** A live run's opaque row version: unchanged while its served row is unchanged, across restarts. */
export interface RunListVersion {
  id: string;
  version: string;
}

export interface RunListResult {
  /** `[]` in a versions reply. */
  runs: RunListRow[];
  /** Matching runs before `limit`. Versions reply: every live run. Ids page: the rows it served. */
  totalCount: number;
  /** Summary metadata is present only when a summary flag was requested. */
  summaryMeta?: RunListSummaryMeta;
  /** Page-scoped family summaries for the returned runs; absent unless includeFamilySummaries is true. */
  familySummaries?: RunFamilyReadinessSummary[];
  /** Page-scoped project analytics for the returned runs; absent unless includeProjectAnalytics is true. */
  projectAnalytics?: RunProjectAnalyticsSummary[];
  /**
   * Versions reply: every live run, in the gateway's base order, which sort ties follow. That order
   * can change across a gateway restart. Ids page: the version of each row it served, in `runs` order.
   */
  versions?: RunListVersion[];
  /** Present when the gateway served a specific list projection (`'summary'`); omitted by older gateways. */
  view?: RunListViewMode;
}
