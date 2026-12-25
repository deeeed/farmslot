// Turns each suite's own output into the metrics perf-nightly.mts stores.
import type {
  PerformanceBudgetVerdict,
  PerformanceSnapshot,
} from '../../../packages/protocol/src/performance/index.js';
import type { PerfMetric } from './perf-trend.mjs';

type Metrics = Record<string, PerfMetric>;

const HISTOGRAMS: Partial<Record<PerformanceBudgetVerdict['metric'], string>> = {
  farmslot_rpc_duration_seconds: 'RPC',
  farmslot_client_cached_paint_seconds: 'cached paint',
  farmslot_client_visible_read_seconds: 'visible read',
  farmslot_client_background_refresh_seconds: 'background refresh',
  farmslot_client_blocking_refresh_seconds: 'blocking refresh',
};

/** The limit performance.mts fails its check at. */
const OVERHEAD_BUDGET_MS = 1;

/** The mean is exact; histogram percentiles are bucket edges, too coarse for a trend. */
export function canaryMetrics(result: {
  snapshot: PerformanceSnapshot;
  verdicts: PerformanceBudgetVerdict[];
  overhead: { addedMedianMs: number };
}): Metrics {
  const { addedMedianMs } = result.overhead;
  const metrics: Metrics = {
    'canary.collection-overhead': {
      suite: 'Gateway and clients',
      label: 'metric collection per call, added median',
      unit: 'ms',
      value: addedMedianMs,
      budget: OVERHEAD_BUDGET_MS,
      verdict: addedMedianMs > OVERHEAD_BUDGET_MS ? 'fail' : 'pass',
    },
  };
  for (const verdict of result.verdicts) {
    const { metric, source, method, cacheSource } = verdict;
    const histogram = result.snapshot.histograms.find(
      ({ name, labels }) =>
        name === metric &&
        (labels.side ?? 'unknown') === source &&
        labels.method === method &&
        labels.cache_source === cacheSource,
    );
    if (!histogram?.count) continue;
    const kind = HISTOGRAMS[metric] ?? metric;
    const label = [source, kind, cacheSource, method].filter(Boolean).join(' ');
    metrics[`canary.${label.replaceAll(' ', '-')}.mean`] = {
      suite: 'Gateway and clients',
      label: `${label}, mean`,
      unit: 'ms',
      value: (histogram.sum / histogram.count) * 1000,
      budget: verdict.budgetSeconds * 1000,
      verdict: verdict.status,
      verdictDetail: `${verdict.withinBudget} of ${verdict.count} samples within ${verdict.budgetSeconds * 1000} ms, 95% needed`,
    };
  }
  return metrics;
}

export interface StreamResult {
  label: string;
  args: { 'max-p95-ms'?: string; 'max-loop-p99-ms'?: string };
  runnerToClientMs: { p50: number; p95: number };
  hostToClientMs: { p50: number; p95: number };
  eventLoopDelayMs: { p50: number; p99: number };
  inOrder: boolean;
  /** Null unless slots are written during the stream. */
  fleetBusiestSecond: number | null;
  fleetLongestSilenceMs: number | null;
  teardownErrors: string[];
}
/** The broadcast limits are native-stream-latency.mts's own. */
export function streamMetrics(result: StreamResult): Metrics {
  const metrics: Metrics = {};
  const add = (key: string, label: string, value: number, limit?: string) => {
    const budget = limit === undefined ? undefined : Number(limit);
    metrics[`stream.${result.label}.${key}`] = {
      suite: 'Native streaming',
      label: `${result.label}: ${label}`,
      unit: 'ms',
      value,
      ...(budget === undefined ? {} : { budget, verdict: value <= budget ? 'pass' : 'fail' }),
    };
  };
  add('runner-p50', 'runner to client p50', result.runnerToClientMs.p50);
  add('runner-p95', 'runner to client p95', result.runnerToClientMs.p95, result.args['max-p95-ms']);
  add('host-p50', 'host to client p50', result.hostToClientMs.p50);
  add('host-p95', 'host to client p95', result.hostToClientMs.p95);
  add('loop-p99', 'event-loop p99', result.eventLoopDelayMs.p99, result.args['max-loop-p99-ms']);
  if (result.fleetLongestSilenceMs !== null)
    add('fleet-silence', 'longest fleet silence', result.fleetLongestSilenceMs, '1000');
  if (result.fleetBusiestSecond !== null)
    metrics[`stream.${result.label}.fleet-busiest-second`] = {
      suite: 'Native streaming',
      label: `${result.label}: most fleet broadcasts in a second`,
      unit: 'count',
      value: result.fleetBusiestSecond,
      budget: 6,
      verdict: result.fleetBusiestSecond <= 6 ? 'pass' : 'fail',
    };
  return metrics;
}

interface Spread {
  median: number;
  p95: number;
}
export function slotMetrics(
  results: Record<string, { scripting?: Spread; renders?: Spread }>,
): Metrics {
  const metrics: Metrics = {};
  for (const [name, { scripting, renders }] of Object.entries(results)) {
    if (!scripting || !renders) continue; // The layout part has checks, not times.
    const key = `slot.${name.toLowerCase().replace(/\W+/g, '-')}`;
    for (const [kind, unit, spread] of [
      ['script', 'ms', scripting],
      ['renders', 'count', renders],
    ] as const) {
      const base = { suite: 'Slot View', unit };
      const label = `${name}: ${kind}`;
      metrics[`${key}.${kind}-median`] = {
        ...base,
        label: `${label} median`,
        value: spread.median,
      };
      metrics[`${key}.${kind}-p95`] = {
        ...base,
        label: `${label} p95`,
        value: spread.p95,
        trackOnly: true,
      };
    }
  }
  return metrics;
}

const BUNDLE_LABELS = {
  initialEntryRawBytes: 'cold start, raw',
  initialEntryGzipBytes: 'cold start, gzip',
  maxInitialChunkRawBytes: 'largest chunk, raw',
  maxInitialChunkGzipBytes: 'largest chunk, gzip',
} as const;
type BundleSizes = Record<keyof typeof BUNDLE_LABELS, number>;

export function bundleMetrics(
  report: BundleSizes & { failures: Array<{ kind: string }> },
  budgets: BundleSizes,
): Metrics {
  const suite = 'Command Center bundle';
  const metrics: Metrics = {};
  for (const key of Object.keys(BUNDLE_LABELS) as Array<keyof typeof BUNDLE_LABELS>)
    metrics[`bundle.${key}`] = {
      suite,
      label: BUNDLE_LABELS[key],
      unit: 'bytes',
      loadProof: true,
      value: report[key],
      budget: budgets[key],
      verdict: report[key] <= budgets[key] ? 'pass' : 'fail',
    };
  const forbidden = report.failures.filter(({ kind }) => kind === 'forbidden-vendor').length;
  metrics['bundle.forbiddenVendors'] = {
    suite,
    label: 'heavy vendors in cold start',
    unit: 'count',
    loadProof: true,
    value: forbidden,
    budget: 0,
    verdict: forbidden ? 'fail' : 'pass',
  };
  return metrics;
}
