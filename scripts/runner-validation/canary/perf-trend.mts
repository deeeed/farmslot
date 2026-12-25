// History and regression rules of the nightly performance suite (perf-nightly.mts). Pure: no I/O.

export type MetricUnit = 'ms' | 'count' | 'bytes';
export interface PerfMetric {
  suite: string;
  label: string;
  unit: MetricUnit;
  value: number;
  budget?: number;
  /** What the verdict counted, when it is not `value` against `budget`. */
  verdictDetail?: string;
  verdict?: 'pass' | 'fail' | 'unmeasured';
  /** Shown and stored, never a regression: the maximum of a few samples is too noisy to alert on. */
  trackOnly?: boolean;
  /** The same on a busy host, as bundle contents are; a busy host mutes every other metric. */
  loadProof?: boolean;
}
export interface SuiteOutcome {
  status: 'ok' | 'error';
  durationS: number;
  error?: string;
}
export interface PerfRun {
  v: 1;
  at: string;
  sha: string;
  host: string;
  cpus: number;
  /** 1, 5 and 15 minute load average before the run started any work. */
  load: number[];
  /** `noisy` ran on a busy host, `partial` lost a suite, `skipped` measured nothing. */
  status: 'clean' | 'noisy' | 'partial' | 'skipped';
  suites: Record<string, SuiteOutcome>;
  metrics: Record<string, PerfMetric>;
}

export const BASELINE_RUNS = 5;
/** Fewer clean runs than this give no baseline, so one odd first night cannot raise an alert. */
export const MIN_BASELINE_RUNS = 3;
export const REGRESSION_RATIO = 1.2;
/** A rise must also be this large: 20% of a 1 ms call is timer noise. */
export const MIN_RISE: Record<MetricUnit, number> = { ms: 2, count: 2, bytes: 1 };
export const BUDGET_WARNING_RATIO = 0.95;
export const NOISY_LOAD_PER_CPU = 0.5;
export const SKIP_LOAD_PER_CPU = 1.5;

export type MetricState = 'breach' | 'regression' | 'warning' | 'noisy' | 'missing' | 'new' | 'ok';
export interface MetricComparison extends PerfMetric {
  id: string;
  baseline: number | null;
  baselineRuns: number;
  /** Change against the baseline, 0.2 for 20% more; null without one or when it is zero. */
  delta: number | null;
  state: MetricState;
}

export function hostState(load1: number, cpus: number): 'quiet' | 'noisy' | 'skip' {
  const perCpu = load1 / cpus;
  if (perCpu > SKIP_LOAD_PER_CPU) return 'skip';
  return perCpu > NOISY_LOAD_PER_CPU ? 'noisy' : 'quiet';
}

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function stateOf(metric: PerfMetric, baseline: number | null, noisy: boolean): MetricState {
  if (noisy && !metric.loadProof) return 'noisy';
  if (metric.verdict === 'fail') return 'breach';
  if (metric.verdict === 'unmeasured') return 'warning';
  if (
    !metric.trackOnly &&
    baseline !== null &&
    metric.value >= baseline * REGRESSION_RATIO &&
    metric.value - baseline >= MIN_RISE[metric.unit]
  )
    return 'regression';
  if (
    metric.unit === 'bytes' &&
    metric.budget &&
    metric.value >= metric.budget * BUDGET_WARNING_RATIO
  )
    return 'warning';
  return baseline === null ? 'new' : 'ok';
}

/** Each metric of `run` against the median of the last clean runs in `earlier` on the same host. */
export function compareRun(run: PerfRun, earlier: PerfRun[]): MetricComparison[] {
  const clean = earlier.filter((past) => past.host === run.host && past.status === 'clean');
  return Object.entries(run.metrics).map(([id, metric]) => {
    const values = clean.flatMap((past) => past.metrics[id]?.value ?? []).slice(-BASELINE_RUNS);
    const baseline = values.length >= MIN_BASELINE_RUNS ? median(values) : null;
    return {
      ...metric,
      id,
      baseline,
      baselineRuns: values.length,
      delta: baseline ? metric.value / baseline - 1 : null,
      state: stateOf(metric, baseline, run.status === 'noisy'),
    };
  });
}

/** The last numbers of what `run` lost, so a skipped or partial night keeps its trends. */
export function unmeasured(run: PerfRun, earlier: PerfRun[]): MetricComparison[] {
  const lost = Object.values(run.suites).some(({ status }) => status === 'error');
  if (!lost && run.status !== 'skipped') return [];
  const seen = new Set(Object.keys(run.metrics));
  return earlier
    .filter(({ host, status }) => host === run.host && status !== 'skipped')
    .slice(-BASELINE_RUNS)
    .toReversed()
    .flatMap((past) => {
      const rows = compareRun(past, []).filter(({ id }) => !seen.has(id));
      for (const { id } of rows) seen.add(id);
      return rows.map((row) => ({ ...row, state: 'missing' as const }));
    });
}

export const alertsOf = (comparisons: MetricComparison[]) =>
  comparisons.filter(({ state }) => state === 'breach' || state === 'regression');

export function formatValue(value: number, unit: MetricUnit): string {
  if (unit === 'bytes') return `${(value / 1000).toFixed(1)} kB`;
  if (unit === 'count') return String(Math.round(value * 10) / 10);
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ms`;
}
export const formatDelta = (delta: number | null) =>
  delta === null ? '–' : `${delta > 0 ? '+' : ''}${(delta * 100).toFixed(1)}%`;

export function describeAlert(alert: MetricComparison): string {
  const value = formatValue(alert.value, alert.unit);
  const name = `${alert.suite}: ${alert.label}`;
  const change =
    alert.baseline === null
      ? ''
      : `, ${formatDelta(alert.delta)} against ${formatValue(alert.baseline, alert.unit)}`;
  if (alert.state === 'regression') return `Regression: ${name} ${value}${change}`;
  const limit =
    alert.verdictDetail ??
    (alert.budget === undefined ? '' : `budget ${formatValue(alert.budget, alert.unit)}`);
  return `Budget breach: ${name} ${value}${limit && ` (${limit})`}${change}`;
}
