import type { AnalyticsQueryParams } from '../contracts/analytics.js';
import type { AnalyticsWindow } from '../contracts/analytics-cost.js';
import { FLOW_TYPES, type FlowType } from '../contracts/runs/flows.js';

import { viewChoiceField, viewListField, viewTextField } from './view-state.js';

/** `#analytics` display state. Defaults are omitted from the hash. */
export type AnalyticsViewTab = 'cost' | 'ops';
export type AnalyticsRange = AnalyticsWindow | 'all' | 'custom';
export type AnalyticsMetric = 'value' | 'billed' | 'tokens';

export const ANALYTICS_RANGES: readonly AnalyticsRange[] = ['24h', '7d', '30d', 'all', 'custom'];
export const ANALYTICS_METRICS: readonly AnalyticsMetric[] = ['value', 'billed', 'tokens'];

export const ANALYTICS_VIEW_FIELDS = {
  view: viewChoiceField<AnalyticsViewTab>('view', 'cost', ['cost', 'ops']),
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

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function dayStart(day: string): string | null {
  if (!DAY.test(day)) return null;
  const ms = Date.parse(`${day}T00:00:00.000Z`);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Why a custom range cannot be queried, or null when it can (or is not custom). */
export function analyticsViewRangeError(view: AnalyticsViewSelection): string | null {
  if (view.range !== 'custom') return null;
  const since = dayStart(view.from);
  const toStart = dayStart(view.to);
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
  if (view.range === '24h' || view.range === '7d' || view.range === '30d')
    params.window = view.range;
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
