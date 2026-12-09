import { isActiveListRun, normalizeRunTags, type Run } from '../contracts/runs.js';
import { Methods } from '../rpc/registry.js';
import type { RunListParams, RunListResult } from '../rpc/run.js';
import type { RunListRow, RunListViewMode } from '../runs/list-row.js';
import {
  runListPage,
  type RunListProjection,
  runListProjection,
  sortRunList,
} from '../runs/run-list-filter.js';

import { canonicalResourceJson, type ResourceReadStamp } from './keys.js';
import { resourceQuery } from './registry.js';
import { type RunDetailTarget, runDetailTarget } from './run-details.js';
import type { ResourceRowsMerge, StoredResourceRows } from './store.js';
import type { ResourceReadResult } from './types.js';

/** The run.list `{ versions: true }` entry: it owns the one shared row collection. */
export const RUN_LIST_COLLECTION_ID = resourceQuery(Methods.RUN_LIST, { versions: true }).id;

/** The owner's own data; the rows hold the version index, projections and bodies. */
export interface RunListCollectionData {
  totalCount: number;
  rowView?: RunListViewMode;
  /** Per-row view overrides persisted only while a full<->summary catch-up migration is partial. */
  rowViews?: Record<string, RunListViewMode>;
  summaryMeta?: RunListResult['summaryMeta'];
  familySummaries?: RunListResult['familySummaries'];
  projectAnalytics?: RunListResult['projectAnalytics'];
}

export type RunListSummaryFlags = Pick<
  RunListParams,
  'includeFamilySummaries' | 'includeProjectAnalytics'
>;

export interface RunListCollectionOptions {
  request(params: RunListParams, signal: AbortSignal): Promise<ResourceReadResult<RunListResult>>;
  /** Writes one merge, fenced to the current store; a store without rows keeps the collection in memory. */
  persist(merge: ResourceRowsMerge): Promise<void>;
  /** Decision 1: the bodies the store keeps, active runs first, then newest. */
  maxBodyBytes: number;
  /** Optional `view` sent on `{ ids }` catch-up pages (`'summary'` for mobile/compact clients). */
  rowView?: RunListViewMode;
}

interface HeldRow {
  version: string;
  rowView: RunListViewMode;
  projection: RunListProjection;
  body?: RunListRow;
  projectionBytes: number;
  bodyBytes: number;
  storedBody: boolean;
}

const encoder = new TextEncoder();
const jsonBytes = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;

/** A view whose summaries the version reply's, computed over every live run, can answer. */
function unfiltered(params: RunListParams): boolean {
  return !(
    params.status ||
    params.active ||
    params.flowType ||
    params.project ||
    params.prNumber != null ||
    params.familyId ||
    params.lane ||
    params.variant !== undefined ||
    params.outcome ||
    params.dateFrom ||
    params.dateTo ||
    params.search ||
    normalizeRunTags(params.tags).length > 0
  );
}

/** The summary flags a view needs from the version reply; filtered views read their own. */
export function runListSummaryFlags(params: RunListParams): RunListSummaryFlags {
  return unfiltered(params)
    ? {
        ...(params.includeFamilySummaries ? { includeFamilySummaries: true } : {}),
        ...(params.includeProjectAnalytics ? { includeProjectAnalytics: true } : {}),
      }
    : {};
}

/** True for the version list itself and its catch-up pages, which no view answers. */
export function isRunListCollectionRead(params: unknown): boolean {
  return (
    !!params &&
    typeof params === 'object' &&
    (Reflect.get(params, 'versions') !== undefined || Reflect.get(params, 'ids') !== undefined)
  );
}

/**
 * Version lists rules 3, 4 and 6: one shared collection of every live run, read by a version list
 * and catch-up pages of changed and missing ids, merged into the store a page at a time.
 */
export class RunListCollection {
  private order: string[] = [];
  private readonly views = new Map<string, RunListResult>();
  private readonly rows = new Map<string, HeldRow>();
  /** Rows removed from memory whose deletion no merge has stored yet. */
  private readonly unstoredDeletes = new Set<string>();
  private listed?: Map<string, string>;
  private data?: RunListCollectionData;
  private dataFlags: RunListSummaryFlags = {};
  /** Per-connection-epoch view negotiated with the gateway (falls back to `'full'` on older gateways). */
  private negotiatedView?: RunListViewMode;
  private inflight?: {
    flags: RunListSummaryFlags;
    promise: Promise<void>;
    controller: AbortController;
  };
  resourceState?: ResourceReadStamp;
  observedAt?: number;

  constructor(private readonly options: RunListCollectionOptions) {}

  /** Holds a collection, from a version reply or the store. */
  get held(): boolean {
    return this.data !== undefined;
  }

  private effectiveView(): RunListViewMode {
    return this.negotiatedView ?? this.options.rowView ?? 'full';
  }

  /** Every id the last version reply listed has its body at the listed version and effective view. */
  get complete(): boolean {
    if (!this.listed) return false;
    const desiredView = this.effectiveView();
    for (const [id, version] of this.listed) {
      const row = this.rows.get(id);
      if (!row?.body || row.version !== version || row.rowView !== desiredView) return false;
    }
    return true;
  }

  /** The last version reply carried every summary `flags` asks for. */
  serves(flags: RunListSummaryFlags): boolean {
    return (
      (!flags.includeFamilySummaries || !!this.dataFlags.includeFamilySummaries) &&
      (!flags.includeProjectAnalytics || !!this.dataFlags.includeProjectAnalytics)
    );
  }

  /** One versions read and its catch-up at a time; a read lacking needed summaries is followed by one. */
  async refresh(flags: RunListSummaryFlags): Promise<void> {
    const covers = (held: RunListSummaryFlags) =>
      (!flags.includeFamilySummaries || held.includeFamilySummaries) &&
      (!flags.includeProjectAnalytics || held.includeProjectAnalytics);
    const running = this.inflight;
    if (running && covers(running.flags)) return running.promise;
    if (running) await running.promise.catch(() => undefined);
    if (this.inflight && covers(this.inflight.flags)) return this.inflight.promise;
    const controller = new AbortController();
    const inflight = {
      flags,
      controller,
      promise: this.read(flags, controller.signal).finally(() => {
        if (this.inflight === inflight) this.inflight = undefined;
      }),
    };
    this.inflight = inflight;
    return inflight.promise;
  }

  private async read(flags: RunListSummaryFlags, signal: AbortSignal): Promise<void> {
    const reply = await this.options.request({ versions: true, ...flags }, signal);
    if (signal.aborted) throw new Error('Run list read superseded');
    const result = reply.data;
    this.views.clear();
    const versions = result.versions ?? [];
    const listed = new Map(versions.map(({ id, version }) => [id, version]));
    // Rule 3: only the version reply decides which rows exist.
    for (const id of [...this.rows.keys()].filter((id) => !listed.has(id))) {
      this.rows.delete(id);
      this.unstoredDeletes.add(id);
    }
    this.order = versions.map(({ id }) => id);
    this.listed = listed;
    const desiredView = this.effectiveView();
    const prevRowView = this.data?.rowView;
    const prevRowViews = this.data?.rowViews;
    this.data = {
      totalCount: result.totalCount,
      ...(prevRowView ? { rowView: prevRowView } : {}),
      ...(prevRowViews ? { rowViews: prevRowViews } : {}),
      ...(result.summaryMeta ? { summaryMeta: result.summaryMeta } : {}),
      ...(result.familySummaries ? { familySummaries: result.familySummaries } : {}),
      ...(result.projectAnalytics ? { projectAnalytics: result.projectAnalytics } : {}),
    };
    this.dataFlags = flags;
    this.resourceState = reply.resourceState;
    let ask = versions
      .filter(({ id, version }) => {
        const row = this.rows.get(id);
        return !row?.body || row.version !== version || row.rowView !== desiredView;
      })
      .map(({ id }) => id);
    let missing: string[] = [];
    let retried = false;
    let committed = false;
    // Rule 4: pages continue after the last served id; ids at or before it that were not served
    // are asked once more, then left for the next version reply.
    while (ask.length > 0) {
      const pageParams: RunListParams =
        desiredView === 'summary' ? { ids: ask, view: 'summary' } : { ids: ask };
      const page = (await this.options.request(pageParams, signal)).data;
      if (signal.aborted) throw new Error('Run list read superseded');
      const served: string[] = [];
      // Record the projection the gateway actually confirmed; older gateways omit `page.view`
      // and return full rows even when asked for `view: 'summary'`.
      const servedView: RunListViewMode = page.view === 'summary' ? 'summary' : 'full';
      if (desiredView === 'summary' && page.runs.length > 0 && servedView === 'full') {
        // Negotiate `'full'` for this connection epoch so unchanged rows stay current without
        // looping full downloads on every refresh; immediately skip remaining unchanged full rows.
        this.negotiatedView = 'full';
        const stillNeedsFetch = (id: string) => {
          const row = this.rows.get(id);
          const expected = listed.get(id);
          return !row?.body || row.version !== expected || row.rowView !== 'full';
        };
        ask = ask.filter(stillNeedsFetch);
        missing = missing.filter(stillNeedsFetch);
      }
      page.runs.forEach((run, index) => {
        if (!listed.has(run.id)) return;
        const pageVersion = page.versions?.[index];
        this.put(
          run,
          pageVersion?.id === run.id ? pageVersion.version : (listed.get(run.id) ?? ''),
          servedView,
        );
        served.push(run.id);
      });
      const last = served.length > 0 ? ask.lastIndexOf(served[served.length - 1]) : -1;
      const servedIds = new Set(served);
      missing.push(...(last < 0 ? ask : ask.slice(0, last + 1)).filter((id) => !servedIds.has(id)));
      ask = last < 0 ? [] : ask.slice(last + 1);
      await this.commit(served);
      committed = true;
      if (ask.length === 0 && !retried && missing.length > 0) {
        retried = true;
        ask = missing;
        missing = [];
      }
    }
    if (!committed) await this.commit([]);
  }

  private put(run: RunListRow, version: string, rowView: RunListViewMode): void {
    this.views.clear();
    const projection = runListProjection(run);
    this.rows.set(run.id, {
      version,
      rowView,
      projection,
      body: run,
      projectionBytes: jsonBytes(projection),
      bodyBytes: jsonBytes(run),
      storedBody: false,
    });
  }

  private syncPersistedRowViews(): void {
    if (!this.data) return;
    const desiredView = this.effectiveView();
    const nonFull: Record<string, RunListViewMode> = {};
    let allDesired = true;
    for (const [id, row] of this.rows) {
      if (row.rowView !== desiredView) allDesired = false;
      if (row.rowView !== 'full') nonFull[id] = row.rowView;
    }
    if (allDesired) {
      this.data = { ...this.data, rowView: desiredView };
      delete this.data.rowViews;
    } else {
      const next: RunListCollectionData = { ...this.data };
      delete next.rowView;
      if (Object.keys(nonFull).length > 0) next.rowViews = nonFull;
      else delete next.rowViews;
      this.data = next;
    }
  }

  /** Writes `changed`, every row whose stored body the bound now keeps or drops, and deletions. */
  private async commit(changed: readonly string[]): Promise<void> {
    this.syncPersistedRowViews();
    const ranked = [...this.rows.entries()]
      .filter(([, row]) => row.body)
      .sort(
        ([, a], [, b]) =>
          Number(isActiveListRun(b.projection)) - Number(isActiveListRun(a.projection)) ||
          Date.parse(b.projection.createdAt) - Date.parse(a.projection.createdAt),
      );
    const keep = new Set<string>();
    let room = this.options.maxBodyBytes;
    for (const [id, row] of ranked) {
      if (row.bodyBytes > room) break;
      keep.add(id);
      room -= row.bodyBytes;
    }
    const write = new Set(changed);
    for (const [id, row] of this.rows) if (row.storedBody !== keep.has(id)) write.add(id);
    const upserts = [...write].flatMap((id) => {
      const row = this.rows.get(id);
      if (!row) return [];
      row.storedBody = keep.has(id);
      return [
        {
          id,
          version: row.version,
          projection: row.projection,
          ...(row.storedBody ? { body: row.body } : {}),
          bytes: row.projectionBytes + (row.storedBody ? row.bodyBytes : 0),
        },
      ];
    });
    const deletes = [...this.unstoredDeletes];
    let bytes = jsonBytes(this.data);
    for (const row of this.rows.values())
      bytes += row.projectionBytes + (row.storedBody ? row.bodyBytes : 0);
    this.observedAt = Date.now();
    await this.options.persist({
      entry: {
        id: RUN_LIST_COLLECTION_ID,
        data: this.data,
        observedAt: this.observedAt,
        accessedAt: this.observedAt,
        bytes,
      },
      upserts,
      deletes,
    });
    for (const id of deletes) this.unstoredDeletes.delete(id);
  }

  /** A cold start's stored collection; it stays stale until a version reply lists every row. */
  hydrate(stored: StoredResourceRows): boolean {
    this.views.clear();
    if (!stored.entry || this.held) return this.held;
    this.data = stored.entry.data as RunListCollectionData;
    // A version reply carries each summary exactly when it was asked for.
    this.dataFlags = {
      ...(this.data.familySummaries ? { includeFamilySummaries: true } : {}),
      ...(this.data.projectAnalytics ? { includeProjectAnalytics: true } : {}),
    };
    this.observedAt = stored.entry.observedAt;
    const storedBaseView: RunListViewMode = this.data.rowView ?? 'full';
    const storedOverrides = this.data.rowViews;
    for (const row of stored.rows) {
      const projection = row.projection as RunListProjection;
      const projectionBytes = jsonBytes(projection);
      this.rows.set(row.id, {
        version: row.version,
        rowView: storedOverrides?.[row.id] ?? storedBaseView,
        projection,
        ...(row.body === undefined ? {} : { body: row.body as Run }),
        projectionBytes,
        bodyBytes: row.body === undefined ? 0 : row.bytes - projectionBytes,
        storedBody: row.body !== undefined,
      });
    }
    this.order = stored.rows.map(({ id }) => id);
    return true;
  }

  private collectRunsForView(
    ids: ReadonlyArray<{ id: string }>,
    requestedView: RunListViewMode,
    explicitSummary: boolean,
  ): RunListRow[] | undefined {
    const runs: RunListRow[] = [];
    for (const { id } of ids) {
      const row = this.rows.get(id);
      if (!row?.body) continue;
      if (requestedView === 'full' && row.rowView !== 'full') return undefined;
      if (explicitSummary && row.rowView !== 'summary') return undefined;
      runs.push(row.body);
    }
    return runs;
  }

  private viewAllowsMode(params: RunListParams): RunListViewMode | undefined {
    if (!this.data) return undefined;
    const requestedView: RunListViewMode = params.view ?? this.options.rowView ?? 'full';
    if (!this.data.rowViews) {
      const heldView: RunListViewMode = this.data.rowView ?? 'full';
      if (requestedView === 'full' && heldView !== 'full') return undefined;
      if (params.view === 'summary' && heldView !== 'summary') return undefined;
    }
    return requestedView;
  }

  /** A run.list view: rows and totals from projections; undefined when it needs its own read. */
  view(params: RunListParams): RunListResult | undefined {
    const requestedView = this.viewAllowsMode(params);
    if (!requestedView || !this.data) return undefined;
    const key = canonicalResourceJson(params);
    const held = this.views.get(key);
    if (held) return held;
    const projections = this.order.flatMap((id) => {
      const row = this.rows.get(id);
      return row ? [row.projection] : [];
    });
    const page = runListPage(projections, params);
    const runs = this.collectRunsForView(page.runs, requestedView, params.view === 'summary');
    if (!runs) return undefined;
    if (!params.includeFamilySummaries && !params.includeProjectAnalytics)
      return this.rememberView(key, { runs, totalCount: page.totalCount });
    // Summaries read payload values the list trim drops, so only the gateway computes them.
    const flags = runListSummaryFlags(params);
    if (
      page.runs.length < page.totalCount ||
      (params.includeFamilySummaries && !flags.includeFamilySummaries) ||
      (params.includeProjectAnalytics && !flags.includeProjectAnalytics) ||
      (flags.includeFamilySummaries && !this.dataFlags.includeFamilySummaries) ||
      (flags.includeProjectAnalytics && !this.dataFlags.includeProjectAnalytics) ||
      !this.data.summaryMeta
    )
      return undefined;
    return this.rememberView(key, {
      runs,
      totalCount: page.totalCount,
      summaryMeta: this.data.summaryMeta,
      ...(params.includeFamilySummaries ? { familySummaries: this.data.familySummaries } : {}),
      ...(params.includeProjectAnalytics ? { projectAnalytics: this.data.projectAnalytics } : {}),
    });
  }

  private rememberView(key: string, view: RunListResult): RunListResult {
    if (this.views.size >= 100 && !this.views.has(key))
      this.views.delete(this.views.keys().next().value!);
    this.views.set(key, view);
    return view;
  }

  /** Every live run's projection, newest first; undefined without a collection. */
  projections(): readonly RunListProjection[] | undefined {
    if (!this.data) return undefined;
    return sortRunList(
      this.order.flatMap((id) => {
        const row = this.rows.get(id);
        return row ? [row.projection] : [];
      }),
      'newest',
    );
  }

  detailTargets(): RunDetailTarget[] {
    return this.order.flatMap((id) => {
      const row = this.rows.get(id);
      return row
        ? [runDetailTarget(row.body ?? row.projection, this.listed?.get(id) ?? row.version)]
        : [];
    });
  }

  /** Forget everything: a new store, owner or refusal. A running read is abandoned. */
  clear(): void {
    this.views.clear();
    this.inflight?.controller.abort();
    this.inflight = undefined;
    this.order = [];
    this.rows.clear();
    this.unstoredDeletes.clear();
    this.listed = undefined;
    this.negotiatedView = undefined;
    this.data = undefined;
    this.dataFlags = {};
    this.resourceState = undefined;
    this.observedAt = undefined;
  }

  /**
   * The connection changed: abandon a running read, keeping what is held, which counts as current
   * again only after a versions read on the new connection.
   */
  abort(): void {
    this.inflight?.controller.abort();
    this.inflight = undefined;
    this.listed = undefined;
    this.negotiatedView = undefined;
  }
}
