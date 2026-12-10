import { parseLiveSessionUsage } from '@farmslot/protocol';

import type {
  HookRecord,
  ObservabilityReading,
  RunnerActivity,
  RunnerSessionDeliveryState,
  StatuslineRecord,
} from './observability-types.js';

export function attachLiveUsage<T>(
  reading: ObservabilityReading<T>,
  rawLiveUsage: unknown,
): ObservabilityReading<T> {
  const liveUsage = parseLiveSessionUsage(rawLiveUsage);
  return liveUsage ? { ...reading, liveUsage } : reading;
}

export function statuslineActivityReading(
  statusline: StatuslineRecord,
  observedAt: number,
): ObservabilityReading<RunnerActivity> {
  return attachLiveUsage(
    {
      value: statusline.busy ? 'tool-running' : 'idle',
      source: 'statusline',
      confidence: 'high',
      observedAt,
    },
    statusline.liveUsage,
  );
}

export function turnActiveDeliveryReading(
  record: HookRecord,
  sessionId: string,
  observedAt: number,
  failureFields: Partial<
    Pick<ObservabilityReading<RunnerSessionDeliveryState>, 'failure' | 'failureKind'>
  >,
): ObservabilityReading<RunnerSessionDeliveryState> {
  return attachLiveUsage(
    {
      value: record.turnActive ? 'active' : 'idle',
      source: 'hook',
      confidence: 'high',
      observedAt,
      ...failureFields,
      ...(record.startupGraceMs === null ||
      (typeof record.startupGraceMs === 'number' &&
        Number.isSafeInteger(record.startupGraceMs) &&
        record.startupGraceMs > 0)
        ? { startupGraceMs: record.startupGraceMs }
        : {}),
      ...(record.lastToolProgressAt === null || typeof record.lastToolProgressAt === 'number'
        ? { lastToolProgressAt: record.lastToolProgressAt }
        : {}),
      ...(typeof record.lastTokenProgressAt === 'number' &&
      Number.isFinite(record.lastTokenProgressAt)
        ? { lastTokenProgressAt: record.lastTokenProgressAt }
        : {}),
      ...(typeof record.turnStartedAt === 'number'
        ? { turnToken: `${sessionId}:${record.turnStartedAt}` }
        : {}),
    },
    record.liveUsage,
  );
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function parseHookJsonl(raw: string | null | undefined): HookRecord[] {
  if (!raw?.trim()) return [];
  const records: HookRecord[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // tail -c can start mid-line; skip malformed fragments.
    const parsed = parseJsonObject(trimmed);
    if (parsed) records.push(parsed as HookRecord);
  }
  return records;
}

export function parseStatuslineJson(raw: string | null | undefined): StatuslineRecord | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  return parseJsonObject(trimmed) as StatuslineRecord | null;
}
