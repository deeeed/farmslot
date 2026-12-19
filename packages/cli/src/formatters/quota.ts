import {
  type ProviderAccountsSnapshot,
  type ProviderQuotaRowModel,
  providerQuotaRows,
  quotaTone,
  quotaWindowTitle,
} from '@farmslot/protocol';

import { bold, dim, green, red, yellow } from '../colors.js';
import { TableRenderer } from '../table.js';

/** `farmslot quota --json` payload: one row per seat with its windows and exact resets. */
export interface QuotaReport {
  checkedAt: string;
  /** Machines the gateway could not probe; their rows are absent or last known. */
  unreachable: string[];
  rows: ProviderQuotaRowModel[];
}

export function quotaReport(snapshot: ProviderAccountsSnapshot, nowMs: number): QuotaReport {
  return {
    checkedAt: snapshot.checkedAt,
    unreachable: snapshot.machines
      .filter((machine) => machine.reachable === false)
      .map((machine) => machine.machine)
      .sort(),
    rows: providerQuotaRows(snapshot, nowMs),
  };
}

const TONE = { ok: green, warn: yellow, fail: red, unknown: dim } as const;

function colorLeft(remaining: number | null): string {
  return TONE[quotaTone(remaining)](remaining === null ? 'n/a' : `${remaining}%`);
}

/** Node-reported text is untrusted: control characters could forge rows or move the cursor. */
function cell(text: string): string {
  return text.replace(/\p{Cc}+/gu, ' ');
}

/** One table line per quota window; a seat without windows gets one line with its reason. */
export function formatQuotaReport(report: QuotaReport): string {
  const table = new TableRenderer()
    .addColumn('MACHINE')
    .addColumn('RUNNER')
    .addColumn('SEAT')
    .addColumn('WINDOW')
    .addColumn('LEFT')
    .addColumn('RESETS')
    .addColumn('NOTE', { shrinkable: true, minWidth: 12 });
  for (const row of report.rows) {
    const seat = row.state === 'active' ? row.profile : `${row.profile} (${row.state})`;
    const error = row.error === null ? null : cell(row.error);
    const note = error ?? (row.sampleAge ? `read ${row.sampleAge} ago` : cell(row.email ?? ''));
    const base = [row.machine, row.runner, seat].map(cell);
    if (!row.windows.length) {
      const reason = error ?? 'quota not reported';
      table.addRow([...base, '-', '-', '-', reason], [...base, '-', '-', '-', dim(reason)]);
      continue;
    }
    for (const window of row.windows) {
      const left = window.remaining === null ? 'n/a' : `${window.remaining}%`;
      const resets = window.resetIn ?? '-';
      const title = cell(quotaWindowTitle(window));
      table.addRow(
        [...base, title, left, resets, note],
        [...base, title, colorLeft(window.remaining), resets, dim(note)],
      );
    }
  }
  const lines = ['', bold('Subscription quota')];
  if (report.unreachable.length)
    lines.push(red(`Unreachable: ${cell(report.unreachable.join(', '))} (last known rows only)`));
  lines.push(report.rows.length ? table.render() : dim('No provider accounts reported.\n'));
  return lines.join('\n');
}
