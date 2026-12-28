import type { AnalyticsQueryParams } from '../contracts/analytics.js';
import {
  ANALYTICS_BUCKETS,
  ANALYTICS_INCLUDES,
  ANALYTICS_WINDOWS,
  USAGE_BILLING_MODES,
} from '../contracts/analytics-cost.js';
import { ASSESSMENT_CONSUMERS } from '../contracts/assessment.js';
import { FLOW_TYPES, RUN_LANES } from '../contracts/runs/flows.js';
import { GLOBAL_CHAT_SESSION_ID } from '../surfaces/command-center.js';

import type { ResourceKey } from './keys.js';

/** Selectors only. Commands, arbitrary input packets, credentials and paths never enter IDs. */
export function domainParams(params: unknown, allowed: readonly string[]): Record<string, unknown> {
  const input = params ?? {};
  if (typeof input !== 'object' || Array.isArray(input))
    throw new Error('Domain observations require an object');
  const value = Object.fromEntries(Object.entries(input).filter(([, item]) => item !== undefined));
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    throw new Error('Domain observations do not accept commands, paths or owner fields');
  return value;
}

export function domainId(value: unknown, name: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/.test(value))
    throw new Error(`Invalid domain selector: ${name}`);
  return value;
}

export function idParams(params: unknown, fields: readonly string[]): Record<string, unknown> {
  const value = domainParams(params, fields);
  for (const field of fields) domainId(value[field], field);
  return value;
}

export function evalDatasetListParams(params: unknown): Record<string, unknown> {
  const { project, includeCases } = domainParams(params, ['project', 'includeCases']);
  if (includeCases !== undefined && typeof includeCases !== 'boolean')
    throw new Error('includeCases must be a boolean');
  return {
    ...(project === undefined ? {} : { project: domainId(project, 'project') }),
    ...(includeCases ? { includeCases } : {}),
  };
}

export function assessmentHistoryParams(params: unknown): Record<string, unknown> {
  const value = domainParams(params, ['before', 'limit', 'consumer']);
  if (value.before !== undefined && (typeof value.before !== 'string' || value.before.length > 100))
    throw new Error('Invalid assessment cursor');
  if (
    value.limit !== undefined &&
    (!Number.isSafeInteger(value.limit) || Number(value.limit) < 1 || Number(value.limit) > 100)
  )
    throw new Error('Invalid assessment page size');
  if (
    value.consumer !== undefined &&
    !ASSESSMENT_CONSUMERS.some((consumer) => consumer === value.consumer)
  )
    throw new Error('Invalid assessment consumer');
  return value;
}

export function triageParams(params: unknown): Record<string, unknown> {
  const value = domainParams(params, ['runId', 'step', 'includeEvidence']);
  domainId(value.runId, 'runId');
  if (
    value.step !== undefined &&
    (typeof value.step !== 'string' || !/^[\w .-]{1,100}$/.test(value.step))
  )
    throw new Error('Invalid triage step');
  if (value.includeEvidence !== undefined && typeof value.includeEvidence !== 'boolean')
    throw new Error('Invalid triage evidence selector');
  return value;
}

function choice<T extends string>(entry: unknown, field: string, allowed: readonly T[]): T {
  const match = allowed.find((item) => item === entry);
  if (match === undefined) throw new Error(`Invalid analytics ${field}`);
  return match;
}

/** Sorted, de-duplicated selector list so equivalent reads share one cache key. */
function choices<T extends string>(
  entry: unknown,
  field: string,
  check: (item: unknown) => T,
): T[] {
  if (!Array.isArray(entry) || entry.length > 50) throw new Error(`Invalid analytics ${field}`);
  return [...new Set(entry.map(check))].sort();
}

function analyticsTime(entry: unknown, field: string): string {
  if (typeof entry !== 'string' || !Number.isFinite(Date.parse(entry)))
    throw new Error(`Invalid analytics time: ${field}`);
  return new Date(entry).toISOString();
}

const ANALYTICS_FIELDS = [
  'project',
  'projects',
  'host',
  'flowType',
  'runner',
  'model',
  'lane',
  'since',
  'until',
  'window',
  'bucket',
  'billing',
  'include',
];

/** Validated, typed `analytics.query` selectors. Shared by the client cache and the gateway. */
export function analyticsQueryParams(params: unknown): AnalyticsQueryParams {
  const value = domainParams(params, ANALYTICS_FIELDS);
  const out: AnalyticsQueryParams = {};
  if (value.project !== undefined) out.project = domainId(value.project, 'project');
  if (value.projects !== undefined)
    out.projects = choices(value.projects, 'projects', (item) => domainId(item, 'projects'));
  if (value.host !== undefined) out.host = domainId(value.host, 'host');
  if (value.runner !== undefined) out.runner = domainId(value.runner, 'runner');
  if (value.flowType !== undefined) out.flowType = choice(value.flowType, 'flowType', FLOW_TYPES);
  if (value.lane !== undefined) out.lane = choice(value.lane, 'lane', RUN_LANES);
  if (value.model !== undefined) {
    const model = value.model;
    if (typeof model !== 'string' || !model || model.length > 200 || /[\x00-\x1f]/.test(model))
      throw new Error('Invalid analytics model');
    out.model = model;
  }
  if (value.since !== undefined) out.since = analyticsTime(value.since, 'since');
  if (value.until !== undefined) out.until = analyticsTime(value.until, 'until');
  if (value.window !== undefined) out.window = choice(value.window, 'window', ANALYTICS_WINDOWS);
  if (value.bucket !== undefined) out.bucket = choice(value.bucket, 'bucket', ANALYTICS_BUCKETS);
  if (value.billing !== undefined)
    out.billing = choices(value.billing, 'billing', (item) =>
      choice(item, 'billing', USAGE_BILLING_MODES),
    );
  if (value.include !== undefined)
    out.include = choices(value.include, 'include', (item) =>
      choice(item, 'include', ANALYTICS_INCLUDES),
    );
  return out;
}

export function analyticsParams(params: unknown): Record<string, unknown> {
  return { ...analyticsQueryParams(params) };
}

export function sessionContextParams(params: unknown): Record<string, unknown> {
  const value = domainParams(params, ['sessionId']);
  const id = typeof value.sessionId === 'string' ? value.sessionId.trim() : value.sessionId;
  const sessionId =
    id === undefined || id === '' || id === 'default'
      ? GLOBAL_CHAT_SESSION_ID
      : domainId(id, 'sessionId');
  if (sessionId.length > 160) throw new Error('Invalid chat session selector');
  return { sessionId };
}

export const prAutomationDependencies = (): ResourceKey[] => [
  { family: 'pr-automation', scope: 'farm' },
  { family: 'runs', scope: 'farm' },
  { family: 'planning', collection: 'dispatch-queue' },
  { family: 'configuration', scope: 'farm' },
];
export const assessmentDependencies = (): ResourceKey[] => [
  // No private assessment IDs are broadcast to other administrators.
  { family: 'assessment', scope: 'farm' },
];
export const copilotRuntimeKey = { family: 'copilot', ownerId: 'gateway-copilot' } as const;

export function observerEvidenceParams(params: unknown): Record<string, unknown> {
  const value = domainParams(params, ['windowMs', 'limit', 'severity', 'type', 'runId', 'slotId']);
  for (const field of ['windowMs', 'limit']) {
    if (
      value[field] !== undefined &&
      (typeof value[field] !== 'number' || !Number.isFinite(value[field]))
    )
      throw new Error(`Invalid observer selector: ${field}`);
  }
  if (value.severity !== undefined && !['info', 'warn', 'error'].includes(String(value.severity)))
    throw new Error('Invalid observer severity');
  for (const field of ['type', 'runId', 'slotId'])
    if (value[field] !== undefined) domainId(value[field], field);
  return {
    ...value,
    windowMs: Math.min(
      24 * 60 * 60 * 1000,
      Math.max(1000, Math.floor(Number(value.windowMs ?? 2 * 60 * 60 * 1000))),
    ),
    limit: Math.min(50, Math.max(1, Math.floor(Number(value.limit ?? 20)))),
  };
}
