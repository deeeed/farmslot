import { html, nothing, type TemplateResult } from 'lit';

import { TSV_EXTS } from '../../utils/artifact-file-types.js';

export const TABULAR_PREVIEW_MAX_ROWS = 500;
const NUMERIC_CELL_RE = /^[+-]?(?:\$)?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[eE][+-]?\d+)?%?$/;

export interface ParsedDelimitedTable {
  delimiter: ',' | '\t';
  headers: string[];
  rows: string[][];
  totalRows: number;
  truncated: boolean;
  numericColumns: boolean[];
  malformed?: string;
}

function normalizeDelimitedInput(raw: string): string {
  const withoutBom = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  return withoutBom.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function parseQuotedField(
  input: string,
  start: number,
  delimiter: ',' | '\t',
): { value: string; nextIndex: number; error?: string } {
  let i = start + 1;
  let value = '';
  while (i < input.length) {
    const ch = input[i];
    if (ch === '"') {
      if (input[i + 1] === '"') {
        value += '"';
        i += 2;
        continue;
      }
      const next = input[i + 1];
      if (next === undefined || next === delimiter || next === '\n') {
        return { value, nextIndex: i + 1 };
      }
      return { value, nextIndex: i + 1, error: 'Unexpected character after closing quote' };
    }
    value += ch;
    i++;
  }
  return { value, nextIndex: i, error: 'Unclosed quoted field' };
}

function parsePlainField(
  input: string,
  start: number,
  delimiter: ',' | '\t',
): { value: string; nextIndex: number; error?: string } {
  let i = start;
  while (i < input.length) {
    const ch = input[i];
    if (ch === delimiter || ch === '\n') break;
    if (ch === '"') {
      return {
        value: input.slice(start, i),
        nextIndex: i,
        error: 'Unexpected quote inside unquoted field',
      };
    }
    i++;
  }
  return { value: input.slice(start, i), nextIndex: i };
}

function parseNextRecord(
  input: string,
  start: number,
  delimiter: ',' | '\t',
): { cells: string[]; nextIndex: number; error?: string } {
  const cells: string[] = [];
  let i = start;
  while (i <= input.length) {
    const parsed =
      input[i] === '"'
        ? parseQuotedField(input, i, delimiter)
        : parsePlainField(input, i, delimiter);
    if (parsed.error) return { cells, nextIndex: parsed.nextIndex, error: parsed.error };
    cells.push(parsed.value);
    i = parsed.nextIndex;
    if (i >= input.length) break;
    if (input[i] === delimiter) {
      i++;
      if (i === input.length) {
        cells.push('');
        break;
      }
      continue;
    }
    if (input[i] === '\n') {
      i++;
      break;
    }
  }
  return { cells, nextIndex: i };
}

function detectNumericColumns(columnCount: number, rows: readonly string[][]): boolean[] {
  const flags: boolean[] = [];
  for (let col = 0; col < columnCount; col++) {
    let sawValue = false;
    let allNumeric = true;
    for (const row of rows) {
      const cell = (row[col] ?? '').trim();
      if (!cell) continue;
      sawValue = true;
      if (!NUMERIC_CELL_RE.test(cell)) {
        allNumeric = false;
        break;
      }
    }
    flags.push(sawValue && allNumeric);
  }
  return flags;
}

/**
 * Zero-dependency RFC-4180 CSV/TSV parser supporting quoted fields, embedded delimiters/newlines,
 * escaped `""` quotes, CRLF normalization, bounded row materialization, and malformed-quote detection.
 */
export function parseDelimitedText(
  raw: string,
  delimiter: ',' | '\t',
  maxRows = TABULAR_PREVIEW_MAX_ROWS,
): ParsedDelimitedTable {
  const input = normalizeDelimitedInput(raw);
  if (!input.length) {
    return {
      delimiter,
      headers: [],
      rows: [],
      totalRows: 0,
      truncated: false,
      numericColumns: [],
    };
  }
  const records: string[][] = [];
  let index = 0;
  let totalDataRows = 0;
  let hasHeader = false;
  let headers: string[] = [];
  let truncated = false;
  while (index < input.length) {
    const record = parseNextRecord(input, index, delimiter);
    if (record.error) {
      return {
        delimiter,
        headers: [],
        rows: [],
        totalRows: 0,
        truncated: false,
        numericColumns: [],
        malformed: record.error,
      };
    }
    index = record.nextIndex;
    const isTrailingEmptyLine =
      index >= input.length &&
      record.cells.length === 1 &&
      record.cells[0] === '' &&
      input.endsWith('\n');
    if (isTrailingEmptyLine) break;
    if (!hasHeader) {
      hasHeader = true;
      headers = record.cells;
      continue;
    }
    totalDataRows++;
    if (records.length < maxRows) {
      records.push(record.cells);
    } else {
      truncated = true;
    }
  }
  const colCount = Math.max(
    headers.length,
    records.reduce((max, row) => Math.max(max, row.length), 0),
  );
  const normalizedHeaders = Array.from(
    { length: colCount },
    (_, col) => headers[col] || `Column ${col + 1}`,
  );
  return {
    delimiter,
    headers: normalizedHeaders,
    rows: records,
    totalRows: totalDataRows,
    truncated,
    numericColumns: detectNumericColumns(colCount, records),
  };
}

export function delimiterForPath(filePath: string): ',' | '\t' {
  return TSV_EXTS.test(filePath) ? '\t' : ',';
}

const TABULAR_PREVIEW_STYLES = `
  .csv-preview { display: flex; flex-direction: column; flex: 1; min-height: 0; overflow: hidden; }
  .csv-banner {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 6px 10px; font-size: 11px; border-bottom: 1px solid #1e1e36;
    background: rgba(245, 158, 11, 0.12); color: #fbbf24; flex-shrink: 0;
  }
  .csv-banner.info { background: rgba(99, 102, 241, 0.12); color: #a5b4fc; }
  .csv-scroll { flex: 1; overflow: auto; min-height: 0; }
  .csv-table { width: 100%; border-collapse: separate; border-spacing: 0; font-size: 12px; }
  .csv-table thead th {
    position: sticky; top: 0; z-index: 2; text-align: left; font-weight: 600;
    padding: 5px 10px; background: #141428; color: #e2e8f0;
    border-bottom: 1px solid #2b2b48; border-right: 1px solid #1e1e36;
    white-space: nowrap;
  }
  .csv-table tbody td {
    padding: 4px 10px; border-bottom: 1px solid #1a1a30; border-right: 1px solid #1a1a30;
    color: #cbd5e1; white-space: pre-wrap; max-width: 360px; overflow-wrap: anywhere;
    vertical-align: top;
  }
  .csv-table tbody tr:hover td { background: rgba(99, 102, 241, 0.08); }
  .csv-table th.row-num, .csv-table td.row-num {
    position: sticky; left: 0; z-index: 1; width: 44px; text-align: right;
    color: #64748b; background: #111122; user-select: none; font-variant-numeric: tabular-nums;
  }
  .csv-table thead th.row-num { z-index: 3; background: #141428; }
  .csv-table th.num, .csv-table td.num { text-align: right; font-variant-numeric: tabular-nums; }
  .csv-empty { padding: 14px; color: #94a3b8; font-size: 12px; }
  .csv-raw-fallback { margin: 0; padding: 10px 14px; overflow: auto; flex: 1; font-size: 12px; }
`;

export interface TabularPreviewContext {
  path: string;
  content: string;
  onSwitchRaw: () => void;
  maxRows?: number;
}

export function renderTabularPreview(ctx: TabularPreviewContext): TemplateResult {
  const delimiter = delimiterForPath(ctx.path);
  const parsed = parseDelimitedText(
    ctx.content,
    delimiter,
    ctx.maxRows ?? TABULAR_PREVIEW_MAX_ROWS,
  );
  if (parsed.malformed) {
    return html`<style>
        ${TABULAR_PREVIEW_STYLES}
      </style>
      <div class="csv-preview" data-testid="workspace-csv-malformed">
        <div class="csv-banner" role="status">
          <span
            >Malformed ${delimiter === '\t' ? 'TSV' : 'CSV'} quotes (${parsed.malformed}). Showing
            raw text.</span
          >
          <button type="button" data-testid="workspace-csv-fallback-raw" @click=${ctx.onSwitchRaw}>
            Open Raw
          </button>
        </div>
        <pre class="csv-raw-fallback">${ctx.content}</pre>
      </div>`;
  }
  if (parsed.headers.length === 0) {
    return html`<style>
        ${TABULAR_PREVIEW_STYLES}
      </style>
      <div class="csv-preview" data-testid="workspace-csv-empty">
        <p class="csv-empty">Empty ${delimiter === '\t' ? 'TSV' : 'CSV'} file.</p>
      </div>`;
  }
  return html`<style>
      ${TABULAR_PREVIEW_STYLES}
    </style>
    <div class="csv-preview" data-testid="workspace-csv-table">
      ${parsed.truncated
        ? html`<div class="csv-banner info" data-testid="workspace-csv-truncated" role="status">
            <span>Showing first ${parsed.rows.length} of ${parsed.totalRows} rows.</span>
            <button type="button" @click=${ctx.onSwitchRaw}>View Raw</button>
          </div>`
        : nothing}
      <div class="csv-scroll">
        <table class="csv-table">
          <thead>
            <tr>
              <th class="row-num" scope="col">#</th>
              ${parsed.headers.map(
                (header, col) =>
                  html`<th class=${parsed.numericColumns[col] ? 'num' : ''} scope="col">
                    ${header}
                  </th>`,
              )}
            </tr>
          </thead>
          <tbody>
            ${parsed.rows.map(
              (row, rowIndex) => html`
                <tr>
                  <td class="row-num">${rowIndex + 1}</td>
                  ${parsed.headers.map(
                    (_, col) =>
                      html`<td class=${parsed.numericColumns[col] ? 'num' : ''}>
                        ${row[col] ?? ''}
                      </td>`,
                  )}
                </tr>
              `,
            )}
          </tbody>
        </table>
      </div>
    </div>`;
}
