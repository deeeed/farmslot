import { afterForegroundPaint } from '../../performance/paint.js';
import type { ResourceReadMethod } from '../registry.js';
import type { GatewayResourceCacheOptions, ResourceReadResult } from '../types.js';

import type { CacheState, QueryEntry } from './types.js';

export type CachePerformanceRecorder = NonNullable<GatewayResourceCacheOptions['performance']>;

export interface CacheMetricsController {
  readonly recorder: CachePerformanceRecorder | undefined;
  setReadContext(signal: AbortSignal, context: { identity: object; blocking: boolean }): void;
  request<T>(
    method: ResourceReadMethod,
    params: unknown,
    signal: AbortSignal,
  ): Promise<ResourceReadResult<T>>;
  recordRead(
    entry: QueryEntry,
    source: 'memory' | 'stored' | 'network' | 'unknown',
    blocking: boolean,
  ): void;
  recordRefreshDuration(
    entry: QueryEntry,
    blocking: boolean,
    started: number | undefined,
    epoch: number | undefined,
  ): void;
  schedulePaintObservation(
    method: ResourceReadMethod,
    source: 'memory' | 'stored' | 'network' | 'unknown',
    started: number,
    epoch: number | undefined,
    isActive: () => boolean,
  ): (() => void) | undefined;
}

function recordReadMetric(
  recorder: CachePerformanceRecorder | undefined,
  entry: QueryEntry,
  source: 'memory' | 'stored' | 'network' | 'unknown',
  blocking: boolean,
): void {
  if (!recorder) return;
  const labels = { method: entry.query.method, cache_source: source };
  recorder.increment('farmslot_client_cache_reads_total', labels);
  if (entry.state.status === 'stale') {
    recorder.increment('farmslot_client_stale_reads_total', labels);
  }
  if (blocking) recorder.increment('farmslot_client_blocking_reads_total', labels);
  const age =
    entry.state.observedAt === undefined ? undefined : (Date.now() - entry.state.observedAt) / 1000;
  if (age !== undefined && Number.isFinite(age) && age >= 0) {
    recorder.observe('farmslot_client_cache_age_seconds', labels, age);
  } else {
    recorder.increment('farmslot_client_unknown_age_total', labels);
  }
}

function recordRefreshDurationMetric(
  recorder: CachePerformanceRecorder | undefined,
  entry: QueryEntry,
  blocking: boolean,
  started: number | undefined,
  epoch: number | undefined,
): void {
  if (!recorder || started === undefined || recorder.epoch !== epoch) return;
  recorder.observe(
    blocking
      ? 'farmslot_client_blocking_refresh_seconds'
      : 'farmslot_client_background_refresh_seconds',
    {
      method: entry.query.method,
      action_class: blocking ? 'interactive-read' : 'background-refresh',
    },
    recorder.clock() - started,
  );
}

function schedulePaintMetric(
  state: CacheState,
  options: GatewayResourceCacheOptions,
  recorder: CachePerformanceRecorder | undefined,
  method: ResourceReadMethod,
  source: 'memory' | 'stored' | 'network' | 'unknown',
  started: number,
  epoch: number | undefined,
  isActive: () => boolean,
): (() => void) | undefined {
  if (!recorder || state.connection.foreground === false) return undefined;
  const cancelPaint = (options.afterPaint ?? afterForegroundPaint)(() => {
    if (
      !isActive() ||
      state.disposed ||
      recorder.epoch !== epoch ||
      state.connection.foreground === false
    ) {
      return;
    }
    recorder.observe(
      source === 'network'
        ? 'farmslot_client_visible_read_seconds'
        : 'farmslot_client_cached_paint_seconds',
      {
        method,
        action_class: source === 'network' ? 'interactive-read' : 'cached-paint',
        cache_source: source,
      },
      recorder.clock() - started,
    );
  });
  if (!cancelPaint) {
    recorder.increment('farmslot_client_unmeasured_paints_total', { method });
  }
  return cancelPaint;
}

export function createCacheMetrics(
  state: CacheState,
  options: GatewayResourceCacheOptions,
): CacheMetricsController {
  const transport = options.transport;
  const recorder = options.performance ?? transport.performance;
  const readContexts = new WeakMap<AbortSignal, { identity: object; blocking: boolean }>();
  const collectionIdentities = new Map<ResourceReadMethod, object>();

  return {
    recorder,
    setReadContext(signal, context) {
      readContexts.set(signal, context);
    },
    request<T>(method: ResourceReadMethod, params: unknown, signal: AbortSignal) {
      const context = readContexts.get(signal);
      let identity = context?.identity ?? collectionIdentities.get(method);
      if (!identity) {
        identity = {};
        collectionIdentities.set(method, identity);
      }
      recorder?.reread(method, identity);
      return transport.request<T>(
        method,
        params,
        signal,
        context?.blocking ? 'interactive-read' : 'background-refresh',
      );
    },
    recordRead: (entry, source, blocking) => recordReadMetric(recorder, entry, source, blocking),
    recordRefreshDuration: (entry, blocking, started, epoch) =>
      recordRefreshDurationMetric(recorder, entry, blocking, started, epoch),
    schedulePaintObservation: (method, source, started, epoch, isActive) =>
      schedulePaintMetric(state, options, recorder, method, source, started, epoch, isActive),
  };
}
