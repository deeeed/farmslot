// Budget evaluation, RPC telemetry summary, and HTML rendering for Hermes CDP page profiles.
import { percentile, round } from '@farmslot/recipe-runner/runtime/cdp-trace';

import type {
  CdpProfileBudget,
  CdpProfileBudgetFailure,
  CdpProfileWindowSummary,
  JsLoopSampleSummary,
  RpcMethodStats,
  RpcTelemetryEntry,
  RpcTelemetrySummary,
} from './cdp-profile-summary.js';

const LIST_RPC_RE = /\.(list|status|overview)$/u;

export function summarizeJsLoopLags(
  lagsMs: readonly number[],
  intervalMs: number,
): JsLoopSampleSummary {
  if (lagsMs.length === 0) {
    return {
      status: 'unavailable',
      sampleCount: 0,
      intervalMs,
      p50LagMs: null,
      p95LagMs: null,
      maxStallMs: null,
      stallsOver50ms: 0,
      stallsOver100ms: 0,
      unavailableReason: 'JS event-loop sampler recorded no ticks during window.',
    };
  }
  const sorted = [...lagsMs].sort((a, b) => a - b);
  return {
    status: 'complete',
    sampleCount: sorted.length,
    intervalMs,
    p50LagMs: round(percentile(sorted, 0.5) ?? 0),
    p95LagMs: round(percentile(sorted, 0.95) ?? 0),
    maxStallMs: round(sorted[sorted.length - 1] ?? 0),
    stallsOver50ms: sorted.filter((v) => v >= 50).length,
    stallsOver100ms: sorted.filter((v) => v >= 100).length,
  };
}

export function summarizeRpcTelemetry(
  entries: readonly RpcTelemetryEntry[],
  available: boolean,
  overflow = false,
): RpcTelemetrySummary {
  if (!available) {
    return {
      status: 'unavailable',
      overflow,
      frameCount: 0,
      listResponseCount: 0,
      runListRowResponseCount: 0,
      totalBytes: 0,
      maxResponseBytes: 0,
      maxListResponseBytes: 0,
      maxRunListRowResponseBytes: 0,
      byMethod: {},
      unavailableReason: 'RPC telemetry ring was unavailable on the target runtime.',
    };
  }
  const byMethod: Record<string, RpcMethodStats> = {};
  let totalBytes = 0;
  let listResponseCount = 0;
  let runListRowResponseCount = 0;
  let maxResponseBytes = 0;
  let maxListResponseBytes = 0;
  let maxRunListRowResponseBytes = 0;

  for (const entry of entries) {
    totalBytes += entry.bytes;
    if (entry.kind === 'res' && entry.ok !== false) {
      if (entry.bytes > maxResponseBytes) maxResponseBytes = entry.bytes;
      if (LIST_RPC_RE.test(entry.method)) {
        listResponseCount += 1;
        if (entry.bytes > maxListResponseBytes) maxListResponseBytes = entry.bytes;
      }
      if (entry.method === 'run.list' && typeof entry.rowCount === 'number' && entry.rowCount > 0) {
        runListRowResponseCount += 1;
        if (entry.bytes > maxRunListRowResponseBytes) maxRunListRowResponseBytes = entry.bytes;
      }
    }
    const existing = byMethod[entry.method];
    if (existing) {
      existing.count += 1;
      existing.totalBytes += entry.bytes;
      if (entry.bytes > existing.maxBytes) existing.maxBytes = entry.bytes;
    } else {
      byMethod[entry.method] = { count: 1, totalBytes: entry.bytes, maxBytes: entry.bytes };
    }
  }

  return {
    status: overflow ? 'partial' : 'complete',
    ...(overflow ? { overflow: true } : {}),
    frameCount: entries.length,
    listResponseCount,
    runListRowResponseCount,
    totalBytes,
    maxResponseBytes,
    maxListResponseBytes,
    maxRunListRowResponseBytes,
    byMethod,
  };
}

function evaluateRpcBudget(
  budget: CdpProfileBudget,
  rpcTelemetry: RpcTelemetrySummary,
  terminalTail: string | undefined,
  inconclusiveReasons: string[],
  failures: CdpProfileBudgetFailure[],
): void {
  if (budget.max_list_rpc_bytes !== undefined) {
    if (rpcTelemetry.status === 'unavailable') {
      inconclusiveReasons.push('RPC payload byte telemetry was unavailable.');
    } else if (rpcTelemetry.overflow) {
      inconclusiveReasons.push(
        'RPC telemetry ring overflowed during this window; earlier responses may have been evicted.',
      );
    } else if (budget.require_run_list_rows) {
      if (rpcTelemetry.runListRowResponseCount === 0) {
        inconclusiveReasons.push(
          'No successful row-bearing run.list RPC response was observed during this window.',
        );
      } else if (rpcTelemetry.maxRunListRowResponseBytes > budget.max_list_rpc_bytes) {
        failures.push({
          metric: 'rpcTelemetry.maxRunListRowResponseBytes',
          limit: budget.max_list_rpc_bytes,
          measured: rpcTelemetry.maxRunListRowResponseBytes,
          detail: `max run.list response ${rpcTelemetry.maxRunListRowResponseBytes} B > budget ${budget.max_list_rpc_bytes} B`,
        });
      }
    } else if (rpcTelemetry.listResponseCount === 0) {
      inconclusiveReasons.push(
        'No successful list/status RPC responses were observed during this window (warm-cache hit cannot prove list RPC size budget).',
      );
    } else if (rpcTelemetry.maxListResponseBytes > budget.max_list_rpc_bytes) {
      failures.push({
        metric: 'rpcTelemetry.maxListResponseBytes',
        limit: budget.max_list_rpc_bytes,
        measured: rpcTelemetry.maxListResponseBytes,
        detail: `max list RPC ${rpcTelemetry.maxListResponseBytes} B > budget ${budget.max_list_rpc_bytes} B`,
      });
    }
  }
  if (budget.require_event) {
    if (rpcTelemetry.status === 'unavailable') {
      inconclusiveReasons.push(
        `Event telemetry unavailable while verifying "${budget.require_event}".`,
      );
    } else if ((rpcTelemetry.byMethod[budget.require_event]?.count ?? 0) === 0) {
      inconclusiveReasons.push(
        `App received zero "${budget.require_event}" gateway events during this window.`,
      );
    }
  }
  if (budget.require_terminal_marker) {
    if (!(terminalTail ?? '').includes(budget.require_terminal_marker)) {
      inconclusiveReasons.push(
        `App terminal buffer did not receive expected marker "${budget.require_terminal_marker}" during this window.`,
      );
    }
  }
}

/** Evaluate explicit regression budgets and coverage gaps (never passes inconclusive captures). */
export function evaluateCdpProfileBudget(
  window: Omit<CdpProfileWindowSummary, 'verdict' | 'inconclusiveReasons' | 'failures'>,
): Pick<CdpProfileWindowSummary, 'verdict' | 'inconclusiveReasons' | 'failures'> {
  const inconclusiveReasons: string[] = [];
  const failures: CdpProfileBudgetFailure[] = [];
  const budget = window.budget;

  if (window.jsProfile.dataLossOccurred || window.jsProfile.overflow) {
    inconclusiveReasons.push(
      window.jsProfile.dataLossReason ?? 'CDP trace reported data loss or buffer overflow.',
    );
  }
  if (budget?.require_profile !== false && window.jsProfile.coverage === 'unavailable') {
    inconclusiveReasons.push(
      window.jsProfile.dataLossReason ?? 'Hermes CPU profile was unavailable for this window.',
    );
  }
  if (budget?.max_js_stall_ms !== undefined) {
    if (window.jsLoop.maxStallMs === null) {
      inconclusiveReasons.push('JS event-loop stall telemetry was unavailable.');
    } else if (window.jsLoop.maxStallMs > budget.max_js_stall_ms) {
      failures.push({
        metric: 'jsLoop.maxStallMs',
        limit: budget.max_js_stall_ms,
        measured: window.jsLoop.maxStallMs,
        detail: `max JS stall ${window.jsLoop.maxStallMs}ms > budget ${budget.max_js_stall_ms}ms`,
      });
    }
  }
  if (budget?.max_p95_lag_ms !== undefined) {
    if (window.jsLoop.p95LagMs === null) {
      inconclusiveReasons.push('JS event-loop p95 lag telemetry was unavailable.');
    } else if (window.jsLoop.p95LagMs > budget.max_p95_lag_ms) {
      failures.push({
        metric: 'jsLoop.p95LagMs',
        limit: budget.max_p95_lag_ms,
        measured: window.jsLoop.p95LagMs,
        detail: `p95 JS lag ${window.jsLoop.p95LagMs}ms > budget ${budget.max_p95_lag_ms}ms`,
      });
    }
  }
  if (budget) {
    evaluateRpcBudget(
      budget,
      window.rpcTelemetry,
      window.terminalTail,
      inconclusiveReasons,
      failures,
    );
  }
  if (budget?.max_transition_ms !== undefined) {
    if (window.transitionMs === undefined) {
      inconclusiveReasons.push('Page transition duration was not recorded for this window.');
    } else if (window.transitionMs > budget.max_transition_ms) {
      failures.push({
        metric: 'transitionMs',
        limit: budget.max_transition_ms,
        measured: window.transitionMs,
        detail: `page transition ${window.transitionMs}ms > budget ${budget.max_transition_ms}ms`,
      });
    }
  }
  if (budget?.min_sustained_fps !== undefined) {
    if (window.uiFrames.lowestSustainedFps === null) {
      inconclusiveReasons.push('Native UI frame timings were unavailable for FPS budget.');
    } else if (window.uiFrames.lowestSustainedFps < budget.min_sustained_fps) {
      failures.push({
        metric: 'uiFrames.lowestSustainedFps',
        limit: budget.min_sustained_fps,
        measured: window.uiFrames.lowestSustainedFps,
        detail: `lowest sustained FPS ${window.uiFrames.lowestSustainedFps} < budget ${budget.min_sustained_fps}`,
      });
    }
  }

  const verdict =
    inconclusiveReasons.length > 0 ? 'inconclusive' : failures.length > 0 ? 'fail' : 'pass';
  return { verdict, inconclusiveReasons, failures };
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function renderCdpProfileHtmlReport(
  windows: readonly CdpProfileWindowSummary[],
  meta: { generatedAtIso: string; platform: string; targetTitle?: string },
): string {
  const rows = windows
    .map((w) => {
      const top = w.jsProfile.topHotspots[0];
      const topLabel = top ? `${top.functionName} (${top.selfMs}ms / ${top.selfPct}%)` : '—';
      const uiLabel =
        w.uiFrames.status === 'complete'
          ? `${w.uiFrames.lowestSustainedFps ?? '—'} fps (${w.uiFrames.droppedFrames} dropped)`
          : 'unavailable';
      return `<tr>
        <td><strong>${escapeHtml(w.title ?? w.id)}</strong><br/><small>${escapeHtml(w.id)}</small></td>
        <td>${escapeHtml(w.verdict)}</td>
        <td>${w.jsLoop.maxStallMs ?? '—'} ms / ${w.jsLoop.p95LagMs ?? '—'} ms</td>
        <td>${w.jsProfile.totalJsBusyPct ?? '—'}% (${escapeHtml(w.jsProfile.traceMode)}:${escapeHtml(w.jsProfile.coverage)})</td>
        <td>${escapeHtml(uiLabel)}</td>
        <td>${w.rpcTelemetry.totalBytes.toLocaleString()} B (max list ${w.rpcTelemetry.maxListResponseBytes.toLocaleString()} B)</td>
        <td>${escapeHtml(topLabel)}</td>
      </tr>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<title>Hermes CDP Page-by-Page Performance Report</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; margin: 24px; color: #111; }
  table { border-collapse: collapse; width: 100%; font-size: 13px; }
  th, td { border: 1px solid #ddd; padding: 8px; text-align: left; vertical-align: top; }
  th { background: #f5f5f7; }
</style>
</head>
<body>
  <h1>Hermes CDP Performance Report</h1>
  <p>Generated: ${escapeHtml(meta.generatedAtIso)} | Platform: ${escapeHtml(meta.platform)} | Target: ${escapeHtml(meta.targetTitle ?? 'unknown')}</p>
  <table>
    <thead>
      <tr>
        <th>Page / Window</th>
        <th>Verdict</th>
        <th>JS Max Stall / p95 Lag</th>
        <th>JS Busy % (mode:coverage)</th>
        <th>UI Frames</th>
        <th>RPC Bytes</th>
        <th>Top JS Hotspot</th>
      </tr>
    </thead>
    <tbody>${rows}</tbody>
  </table>
</body>
</html>\n`;
}
