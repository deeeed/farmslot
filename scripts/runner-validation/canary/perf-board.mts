// The trend board of perf-nightly.mts: one self-contained HTML file, no external requests.
import { BOARD_CSS, BOARD_SCRIPT } from './perf-board-assets.mjs';
import {
  alertsOf,
  BASELINE_RUNS,
  describeAlert,
  formatDelta,
  formatValue,
  type MetricComparison,
  MIN_BASELINE_RUNS,
  type PerfRun,
} from './perf-trend.mjs';

/** Nights drawn; the JSONL keeps all of them. */
const SHOWN_RUNS = 60;
const WIDTH = 220;
const HEIGHT = 44;
const PAD = 6;

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const escape = (text: string) => text.replace(/[&<>"]/g, (character) => ESCAPES[character]!);

const STATES: Record<MetricComparison['state'], string> = {
  breach: '✕ Over budget',
  regression: '▲ Regression',
  warning: '! Near budget',
  noisy: '~ Busy host',
  missing: '– Not measured, last value',
  new: '· No baseline yet',
  ok: '✓ OK',
};
const stateText = ({ state, verdict }: MetricComparison) =>
  verdict === 'unmeasured' && state === 'warning' ? '! Too few samples' : STATES[state];

function sparkline(metric: MetricComparison, runs: PerfRun[]): string {
  const points = runs.flatMap((run, index) => {
    const value = run.metrics[metric.id]?.value;
    return value === undefined ? [] : [{ run, index, value }];
  });
  return points.length ? draw(metric, runs.length, points) : '';
}

function draw(
  metric: MetricComparison,
  slots: number,
  points: Array<{ run: PerfRun; index: number; value: number }>,
): string {
  const levels = points.map(({ value }) => value);
  if (metric.baseline !== null) levels.push(metric.baseline);
  const low = Math.min(...levels);
  // Never zoom in on less than a tenth of the value: steady numbers must look steady.
  const span = Math.max(Math.max(...levels) - low, Math.abs(low) * 0.1, 0.001);
  const x = (index: number) =>
    slots === 1 ? WIDTH / 2 : PAD + (index / (slots - 1)) * (WIDTH - 2 * PAD);
  const y = (value: number) => HEIGHT - PAD - ((value - low) / span) * (HEIGHT - 2 * PAD);
  const at = points.map(({ run, index, value }) => ({
    x: Math.round(x(index) * 10) / 10,
    y: Math.round(y(value) * 10) / 10,
    text: `${run.at.slice(0, 16).replace('T', ' ')} UTC, ${run.sha.slice(0, 8)}: ${formatValue(value, metric.unit)}${run.status === 'clean' ? '' : ` (${run.status})`}`,
  }));
  const last = at.at(-1)!;
  const baseline =
    metric.baseline === null
      ? ''
      : `<line class="base" x1="${PAD}" x2="${WIDTH - PAD}" y1="${y(metric.baseline)}" y2="${y(metric.baseline)}"/>`;
  const name = escape(`${metric.label}: ${points.length} runs, latest ${last.text}`);
  return (
    `<svg class="spark" viewBox="0 0 ${WIDTH} ${HEIGHT}" width="${WIDTH}" height="${HEIGHT}" role="img" tabindex="0" aria-label="${name}" data-points="${escape(JSON.stringify(at))}">` +
    `${baseline}<polyline points="${at.map((point) => `${point.x},${point.y}`).join(' ')}"/>` +
    `<circle class="last" cx="${last.x}" cy="${last.y}" r="4"/><line class="cross" y1="0" y2="${HEIGHT}" hidden/></svg>`
  );
}

function row(metric: MetricComparison, runs: PerfRun[]): string {
  const cell = (name: string, content: string) =>
    `<td data-label="${name}"><span>${content}</span></td>`;
  const budget = metric.budget === undefined ? '–' : formatValue(metric.budget, metric.unit);
  const baseline = metric.baseline === null ? '–' : formatValue(metric.baseline, metric.unit);
  const flagged = ['breach', 'regression', 'warning'].includes(metric.state);
  const detail = metric.trackOnly
    ? 'tracked, no alert'
    : metric.state !== 'missing' && metric.verdict !== 'pass' && metric.verdictDetail;
  const note = detail ? ` <small>${escape(detail)}</small>` : '';
  return (
    `<tr data-flagged="${flagged}"><th scope="row">${escape(metric.label)}${note}</th>` +
    `<td class="trend">${sparkline(metric, runs)}</td>` +
    cell('Latest', `<b>${formatValue(metric.value, metric.unit)}</b>`) +
    cell('Baseline', baseline) +
    cell('Change', formatDelta(metric.delta)) +
    cell('Budget', budget) +
    cell('Status', `<span class="state ${metric.state}">${stateText(metric)}</span>`) +
    '</tr>'
  );
}

function banner(latest: PerfRun, comparisons: MetricComparison[]): string {
  const alerts = alertsOf(comparisons);
  const failures = Object.entries(latest.suites).filter(([, { status }]) => status === 'error');
  const list = (items: string[]) =>
    `<ul>${items.map((item) => `<li>${escape(item)}</li>`).join('')}</ul>`;
  const parts: string[] = [];
  if (alerts.length)
    parts.push(
      `<section class="banner bad" role="alert"><h2>✕ ${alerts.length} regression or budget alert${alerts.length > 1 ? 's' : ''}</h2>${list(alerts.map(describeAlert))}</section>`,
    );
  if (failures.length)
    parts.push(
      `<section class="banner bad" role="alert"><h2>✕ ${failures.length} suite${failures.length > 1 ? 's' : ''} did not measure</h2>${list(failures.map(([name, { error }]) => `${name}: ${error}`))}</section>`,
    );
  const load = `load ${latest.load[0]!.toFixed(1)} on ${latest.cpus} CPUs`;
  if (latest.status === 'skipped')
    parts.push(
      `<section class="banner"><h2>! Skipped: the host was too busy</h2><p>${load}. Nothing was measured; the tables hold the last values.</p></section>`,
    );
  if (latest.status === 'noisy')
    parts.push(
      `<section class="banner"><h2>! Busy host</h2><p>${load}. Times are shown but raise no alert, and this run is not a baseline.</p></section>`,
    );
  if (!parts.length)
    parts.push('<section class="banner good"><h2>✓ No regression or budget breach</h2></section>');
  return parts.join('');
}

export function renderBoard(history: PerfRun[], comparisons: MetricComparison[]): string {
  const latest = history.at(-1)!;
  const runs = history
    .filter(({ host, status }) => host === latest.host && status !== 'skipped')
    .slice(-SHOWN_RUNS);
  const suites = [...new Set(comparisons.map(({ suite }) => suite))];
  const head = ['Metric', 'Trend', 'Latest', 'Baseline', 'Change', 'Budget', 'Status']
    .map((name) => `<th scope="col">${name}</th>`)
    .join('');
  const tables = suites.map((suite) => {
    const rows = comparisons.filter((metric) => metric.suite === suite);
    return `<section class="suite"><h2>${escape(suite)}</h2><table><thead><tr>${head}</tr></thead><tbody>${rows.map((metric) => row(metric, runs)).join('')}</tbody></table></section>`;
  });
  const facts = [
    `${latest.at.slice(0, 16).replace('T', ' ')} UTC`,
    latest.host,
    latest.sha.slice(0, 8),
    `load ${latest.load.map((value) => value.toFixed(1)).join(' / ')} on ${latest.cpus} CPUs`,
    `${latest.status} run`,
    `${runs.length} runs shown`,
  ];
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Farmslot nightly performance trend</title>
<style>${BOARD_CSS}</style>
</head>
<body>
<main>
<header>
<h1>Nightly performance trend</h1>
<p>${facts.map((fact) => `<span>${escape(fact)}</span>`).join('')}</p>
<div class="controls"><label><input type="checkbox" id="flagged"> Flagged only</label><button type="button" id="theme">Switch theme</button></div>
</header>
${banner(latest, comparisons)}
${tables.join('\n')}
<p class="note">Baseline: median of the last ${BASELINE_RUNS} clean runs on this host, once there are ${MIN_BASELINE_RUNS}; drawn as the dashed line. Hover, tap or focus a trend and use the arrow keys to read each run.</p>
</main>
<div id="tip" role="status" hidden></div>
<script>${BOARD_SCRIPT}</script>
</body>
</html>
`;
}
