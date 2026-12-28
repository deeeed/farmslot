import type { AnalyticsCostResult, AnalyticsUsageTotals } from '../contracts/analytics-cost.js';

/** Flat CSV rows for one cost result: every grouping shares the totals columns. */
export const ANALYTICS_COST_CSV_COLUMNS = [
  'section',
  'key',
  'billing',
  'count',
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'reasoningTokens',
  'totalTokens',
  'valueUsd',
  'billedUsd',
  'cacheSavingsUsd',
  'receipts',
  'unpricedReceipts',
] as const;

export type AnalyticsCostCsvRow = Record<(typeof ANALYTICS_COST_CSV_COLUMNS)[number], string>;

function rowFromCells(cells: readonly string[]): AnalyticsCostCsvRow {
  const at = (i: number) => cells[i] ?? '';
  return {
    section: at(0),
    key: at(1),
    billing: at(2),
    count: at(3),
    inputTokens: at(4),
    outputTokens: at(5),
    cacheReadTokens: at(6),
    cacheWriteTokens: at(7),
    reasoningTokens: at(8),
    totalTokens: at(9),
    valueUsd: at(10),
    billedUsd: at(11),
    cacheSavingsUsd: at(12),
    receipts: at(13),
    unpricedReceipts: at(14),
  };
}

function row(
  section: string,
  key: string,
  billing: string,
  count: number | null,
  t: AnalyticsUsageTotals,
): AnalyticsCostCsvRow {
  return rowFromCells([
    section,
    key,
    billing,
    count == null ? '' : String(count),
    ...[
      t.inputTokens,
      t.outputTokens,
      t.cacheReadTokens,
      t.cacheWriteTokens,
      t.reasoningTokens,
      t.totalTokens,
      t.valueUsd,
      t.billedUsd,
      t.cacheSavingsUsd,
      t.receipts,
      t.unpricedReceipts,
    ].map(String),
  ]);
}

export function analyticsCostCsvRows(cost: AnalyticsCostResult): AnalyticsCostCsvRow[] {
  return [
    row('total', 'all', '', cost.runs + cost.sessions, cost.totals),
    ...cost.byProject.map((p) => row('project', p.project, '', p.runs + p.sessions, p)),
    ...cost.byModel.map((m) => row('model', m.model, m.billing, null, m)),
    ...cost.bySeat.map((s) => row('seat', s.seat, s.billing, null, s)),
    ...(cost.byAccount ?? []).map((a) =>
      row('account', a.accountRef ?? 'unattributed', 'subscription', null, a),
    ),
    ...Object.entries(cost.byRole).map(([role, t]) => row('role', role, '', null, t)),
    ...Object.entries(cost.byFlow).map(([flow, t]) => row('flow', flow, '', null, t)),
    ...cost.topRuns.map((r) => row('run', r.runId, '', null, r)),
  ];
}

function csvCell(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

export function analyticsCostCsv(cost: AnalyticsCostResult): string {
  const lines = [ANALYTICS_COST_CSV_COLUMNS.join(',')];
  for (const entry of analyticsCostCsvRows(cost))
    lines.push(ANALYTICS_COST_CSV_COLUMNS.map((column) => csvCell(entry[column])).join(','));
  return `${lines.join('\n')}\n`;
}

/** RFC 4180 reader for files written by `analyticsCostCsv`. */
export function parseAnalyticsCostCsv(text: string): AnalyticsCostCsvRow[] {
  const records: string[][] = [];
  let cell = '';
  let current: string[] = [];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      current.push(cell);
      cell = '';
    } else if (ch === '\n') {
      current.push(cell);
      records.push(current);
      current = [];
      cell = '';
    } else if (ch !== '\r') cell += ch;
  }
  if (cell || current.length) records.push([...current, cell]);
  const [header, ...body] = records;
  if (header?.join(',') !== ANALYTICS_COST_CSV_COLUMNS.join(','))
    throw new Error('Not an analytics cost export');
  return body.map(rowFromCells);
}

export function analyticsCostJson(cost: AnalyticsCostResult): string {
  return `${JSON.stringify(cost, null, 2)}\n`;
}
