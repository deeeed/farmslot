import type { AnalyticsQueryParams } from '../contracts/analytics.js';
import { ANALYTICS_WINDOWS, type AnalyticsWindow } from '../contracts/analytics-cost.js';
import { FLOW_TYPES, type FlowType } from '../contracts/runs/flows.js';

import {
  ANALYTICS_OPS_DIMENSIONS,
  type AnalyticsOpsDimensionKey,
  type AnalyticsOpsFilters,
} from './analytics-ops-view.js';
import {
  viewChoiceField,
  viewListField,
  type ViewStateField,
  type ViewStateValues,
  viewTextField,
} from './view-state.js';

/** `#analytics` display state. Defaults are omitted from the hash. */
export type AnalyticsViewTab = 'cost' | 'ops';
export type AnalyticsRange = AnalyticsWindow | 'all' | 'custom';
export type AnalyticsMetric = 'value' | 'billed' | 'tokens';

export const ANALYTICS_VIEW_TABS: readonly AnalyticsViewTab[] = ['cost', 'ops'];
export const ANALYTICS_RANGES: readonly AnalyticsRange[] = [...ANALYTICS_WINDOWS, 'all', 'custom'];
export const ANALYTICS_METRICS: readonly AnalyticsMetric[] = ['value', 'billed', 'tokens'];

export const ANALYTICS_VIEW_FIELDS = {
  view: viewChoiceField<AnalyticsViewTab>('view', 'cost', ANALYTICS_VIEW_TABS),
  range: viewChoiceField<AnalyticsRange>('range', '7d', ANALYTICS_RANGES),
  projects: viewListField('project', [], 'csv'),
  metric: viewChoiceField<AnalyticsMetric>('metric', 'value', ANALYTICS_METRICS),
  from: viewTextField('from'),
  to: viewTextField('to'),
  host: viewTextField('host'),
  flowType: viewChoiceField<FlowType | ''>('flowType', '', ['', ...FLOW_TYPES]),
  runner: viewTextField('runner'),
  model: viewTextField('model'),
} as const;

/** Display label of a tab or range id: `Cost`, `All`, `24h`. */
export function analyticsOptionLabel(id: AnalyticsViewTab | AnalyticsRange): string {
  return id.charAt(0).toUpperCase() + id.slice(1);
}

export interface AnalyticsViewSelection {
  view: AnalyticsViewTab;
  range: AnalyticsRange;
  projects: readonly string[];
  /** Custom range bounds as `YYYY-MM-DD` (UTC days, `to` inclusive). */
  from: string;
  to: string;
  host?: string;
  flowType?: FlowType | '';
  runner?: string;
  model?: string;
}

/** The selection held by one view state (URL hash or native route params). */
export function readAnalyticsSelection(view: {
  get<T>(field: ViewStateField<T>): T;
}): AnalyticsViewSelection {
  const F = ANALYTICS_VIEW_FIELDS;
  return {
    view: view.get(F.view),
    range: view.get(F.range),
    projects: view.get(F.projects),
    from: view.get(F.from),
    to: view.get(F.to),
    host: view.get(F.host),
    flowType: view.get(F.flowType),
    runner: view.get(F.runner),
    model: view.get(F.model),
  };
}

export function analyticsOpsFilters(view: AnalyticsViewSelection): AnalyticsOpsFilters {
  const filters: AnalyticsOpsFilters = {};
  for (const { key } of ANALYTICS_OPS_DIMENSIONS) if (view[key]) filters[key] = view[key];
  return filters;
}

/** Switch the range; custom bounds only outlive a switch to `custom`. */
export function selectAnalyticsRange(values: ViewStateValues, range: AnalyticsRange): void {
  values.set(ANALYTICS_VIEW_FIELDS.range, range);
  if (range === 'custom') return;
  values.set(ANALYTICS_VIEW_FIELDS.from, '');
  values.set(ANALYTICS_VIEW_FIELDS.to, '');
}

export function toggleAnalyticsProject(projects: readonly string[], project: string): string[] {
  return projects.includes(project)
    ? projects.filter((p) => p !== project)
    : [...projects, project].sort();
}

/** Select one ops dimension value, or clear it when it is already selected or empty. */
export function toggleAnalyticsOpsFilter(
  values: ViewStateValues,
  key: AnalyticsOpsDimensionKey,
  value: string,
): void {
  if (key === 'flowType') {
    // Dimension values are strings; the field's own reader keeps only known flows.
    const field = ANALYTICS_VIEW_FIELDS.flowType;
    const flow = field.read(new URLSearchParams({ [field.key]: value }));
    values.set(field, values.get(field) === flow ? '' : flow);
    return;
  }
  const field = ANALYTICS_VIEW_FIELDS[key];
  values.set(field, values.get(field) === value ? '' : value);
}

export function clearAnalyticsFilters(values: ViewStateValues): void {
  for (const { key } of ANALYTICS_OPS_DIMENSIONS) values.set(ANALYTICS_VIEW_FIELDS[key], '');
  values.set(ANALYTICS_VIEW_FIELDS.projects, []);
}

/** A relative-window result older than this is re-read, since time passing emits no change. */
export const ANALYTICS_WINDOW_MAX_AGE_MS = 5 * 60_000;

/** Records age out of a relative window with no append, so a settled relative window expires. */
export function analyticsWindowExpired(
  range: AnalyticsRange,
  read: { status: string; observedAt?: number },
  now: number,
): boolean {
  return (
    range !== 'all' &&
    range !== 'custom' &&
    read.status === 'ready' &&
    read.observedAt !== undefined &&
    now - read.observedAt >= ANALYTICS_WINDOW_MAX_AGE_MS
  );
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function dayStart(day: string): string | null {
  if (!DAY.test(day)) return null;
  const ms = Date.parse(`${day}T00:00:00.000Z`);
  if (!Number.isFinite(ms)) return null;
  // Date.parse rolls an impossible day over (February 30 becomes March 2).
  const start = new Date(ms).toISOString();
  return start.startsWith(day) ? start : null;
}

/** Why a custom range cannot be queried, or null when it can (or is not custom). */
export function analyticsViewRangeError(view: AnalyticsViewSelection): string | null {
  if (view.range !== 'custom') return null;
  const since = dayStart(view.from);
  const toStart = dayStart(view.to);
  if (view.from && !since) return 'The From date is not a valid date.';
  if (view.to && !toStart) return 'The To date is not a valid date.';
  return since && toStart && since > toStart ? 'The From date is after the To date.' : null;
}

/**
 * Query params for a view selection. Relative ranges resolve on the gateway at read time, so a
 * long-open dashboard never holds a stale lower bound. An incomplete custom range reads all time.
 */
export function analyticsQueryParamsForView(view: AnalyticsViewSelection): AnalyticsQueryParams {
  const params: AnalyticsQueryParams = {
    include: [view.view],
  };
  if (view.projects.length === 1) params.project = view.projects[0];
  else if (view.projects.length > 1) params.projects = [...view.projects].sort();
  const window = ANALYTICS_WINDOWS.find((id) => id === view.range);
  if (window) params.window = window;
  else if (view.range === 'custom') {
    const since = dayStart(view.from);
    const toStart = dayStart(view.to);
    if (since) params.since = since;
    if (toStart) params.until = new Date(Date.parse(toStart) + 86_400_000).toISOString();
  }
  if (view.view === 'ops') {
    if (view.host) params.host = view.host;
    if (view.runner) params.runner = view.runner;
    if (view.model) params.model = view.model;
    if (view.flowType) params.flowType = view.flowType;
  }
  return params;
}
