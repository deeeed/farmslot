// app.cdp_profile action for @farmslot/adapter-rn.
// phase=start opens a bounded per-page Hermes CDP capture (streaming Tracing with Profiler
// fallback + JS event-loop stall sampler + passive RPC payload telemetry), phase=end closes it
// and saves <id>-trace.json.gz, <id>.cpuprofile, and <id>-summary.json, and phase=report writes
// cdp-profile/report.json + report.html and fails if any window broke its budget or was inconclusive.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type ActionExecutionContext,
  type ActionHandler,
  type ActionResult,
  RecipeExecutionError,
} from '@farmslot/recipe-runner';

import {
  type ActiveCdpCapture,
  startMetroCdpCapture,
  symbolicateHotspotsWithMetro,
} from './cdp-profile-client.js';
import {
  type CdpProfileBudget,
  type CdpProfileWindowSummary,
  evaluateCdpProfileBudget,
  renderCdpProfileHtmlReport,
  summarizeCpuProfile,
  summarizeJsLoopLags,
  summarizeRpcTelemetry,
  summarizeUiFramesFromTraceEvents,
} from './cdp-profile-summary.js';

export const CDP_PROFILE_ACTION = 'app.cdp_profile';

interface OpenWindow {
  id: string;
  title?: string;
  startedAtMs: number;
  capture: ActiveCdpCapture;
}

export interface CdpProfileSession {
  handler: ActionHandler;
  close(): Promise<void>;
}

function readNumberParam(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    throw new RecipeExecutionError(
      'harness',
      `${CDP_PROFILE_ACTION} ${label} must be a positive number.`,
    );
  }
  return num;
}

function parseBudget(raw: unknown): CdpProfileBudget | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const budget: CdpProfileBudget = {};
  const maxStall = readNumberParam(obj.max_js_stall_ms, 'budget.max_js_stall_ms');
  const maxLag = readNumberParam(obj.max_p95_lag_ms, 'budget.max_p95_lag_ms');
  const maxRpc = readNumberParam(obj.max_list_rpc_bytes, 'budget.max_list_rpc_bytes');
  const maxTransition = readNumberParam(obj.max_transition_ms, 'budget.max_transition_ms');
  const minFps = readNumberParam(obj.min_sustained_fps, 'budget.min_sustained_fps');
  if (maxStall !== undefined) budget.max_js_stall_ms = maxStall;
  if (maxLag !== undefined) budget.max_p95_lag_ms = maxLag;
  if (maxRpc !== undefined) budget.max_list_rpc_bytes = maxRpc;
  if (maxTransition !== undefined) budget.max_transition_ms = maxTransition;
  if (minFps !== undefined) budget.min_sustained_fps = minFps;
  if (typeof obj.require_profile === 'boolean') budget.require_profile = obj.require_profile;
  if (typeof obj.require_run_list_rows === 'boolean') {
    budget.require_run_list_rows = obj.require_run_list_rows;
  }
  if (typeof obj.require_event === 'string' && obj.require_event.trim().length > 0) {
    budget.require_event = obj.require_event.trim();
  }
  if (
    typeof obj.require_terminal_marker === 'string' &&
    obj.require_terminal_marker.trim().length > 0
  ) {
    budget.require_terminal_marker = obj.require_terminal_marker.trim();
  }
  return Object.keys(budget).length > 0 ? budget : undefined;
}

interface CdpSessionState {
  env: NodeJS.ProcessEnv;
  openWindows: Map<string, OpenWindow>;
  completed: CdpProfileWindowSummary[];
  lastTargetTitle?: string;
}

function requireMetroPort(env: NodeJS.ProcessEnv): string {
  const port = env.METRO_PORT?.trim();
  if (!port || !/^[1-9]\d*$/.test(port)) {
    throw new RecipeExecutionError(
      'environment',
      `${CDP_PROFILE_ACTION} requires METRO_PORT to connect to Hermes CDP.`,
    );
  }
  return port;
}

async function runCdpStart(
  state: CdpSessionState,
  node: Record<string, unknown>,
  context: ActionExecutionContext,
): Promise<ActionResult> {
  const id = typeof node.id === 'string' ? node.id.trim() : '';
  if (!id) {
    throw new RecipeExecutionError(
      'harness',
      `${CDP_PROFILE_ACTION} phase=start requires a non-empty id.`,
    );
  }
  if (state.openWindows.size > 0) {
    throw new RecipeExecutionError(
      'harness',
      `${CDP_PROFILE_ACTION} window ${[...state.openWindows.keys()][0]} is still open; end it before starting ${id}.`,
    );
  }
  const title = typeof node.title === 'string' ? node.title.trim() : undefined;
  const samplingIntervalUs = readNumberParam(node.sampling_interval_us, 'sampling_interval_us');
  const capture = await startMetroCdpCapture({
    id,
    metroPort: requireMetroPort(state.env),
    artifactsDir: context.artifactsDir,
    platform: (state.env.PLATFORM ?? 'ios').toLowerCase(),
    origin: state.env.FARMSLOT_METRO_ORIGIN,
    targetId: state.env.FARMSLOT_CDP_TARGET_ID,
    appIdHint: state.env.FARMSLOT_RECIPE_APP_ID ?? state.env.BUNDLE_ID,
    samplingIntervalUs,
  });
  state.openWindows.set(id, { id, title, startedAtMs: Date.now(), capture });
  return { output: { action: CDP_PROFILE_ACTION, phase: 'start', id, status: 'started' } };
}

async function runCdpEnd(
  state: CdpSessionState,
  node: Record<string, unknown>,
  context: ActionExecutionContext,
): Promise<ActionResult> {
  const id = typeof node.id === 'string' ? node.id.trim() : '';
  const active = id ? state.openWindows.get(id) : undefined;
  if (!active) {
    throw new RecipeExecutionError(
      'harness',
      `${CDP_PROFILE_ACTION} phase=end found no open window for id="${id}".`,
    );
  }
  state.openWindows.delete(id);
  const result = await active.capture.stop();
  const endedAtMs = Date.now();
  if (result.targetTitle) state.lastTargetTitle = result.targetTitle;
  const cpuSummary = summarizeCpuProfile(result.cpuProfile);
  const topHotspots = await symbolicateHotspotsWithMetro(
    requireMetroPort(state.env),
    cpuSummary.topHotspots,
    state.env.FARMSLOT_METRO_ORIGIN,
  );
  const coverage =
    result.traceMode === 'unavailable' || !result.cpuProfile
      ? 'unavailable'
      : result.dataLossOccurred || result.overflow
        ? 'partial'
        : 'complete';
  const budget = parseBudget(node.budget);
  const transitionMs = readNumberParam(node.transition_ms, 'transition_ms');
  const base: Omit<CdpProfileWindowSummary, 'verdict' | 'inconclusiveReasons' | 'failures'> = {
    id: active.id,
    ...(active.title ? { title: active.title } : {}),
    startedAtIso: new Date(active.startedAtMs).toISOString(),
    endedAtIso: new Date(endedAtMs).toISOString(),
    durationMs: Math.max(0, endedAtMs - active.startedAtMs),
    ...(transitionMs !== undefined ? { transitionMs } : {}),
    uiFrames: summarizeUiFramesFromTraceEvents(result.retainedTraceEvents),
    jsLoop: summarizeJsLoopLags(result.jsLoopLagsMs, result.jsLoopIntervalMs),
    jsProfile: {
      traceMode: result.traceMode,
      coverage,
      dataLossOccurred: result.dataLossOccurred,
      overflow: result.overflow,
      ...(result.dataLossReason ? { dataLossReason: result.dataLossReason } : {}),
      ...cpuSummary,
      topHotspots,
      ...(result.cpuProfilePath ? { cpuProfilePath: result.cpuProfilePath } : {}),
      ...(result.tracePath ? { tracePath: result.tracePath } : {}),
    },
    rpcTelemetry: summarizeRpcTelemetry(result.rpcEntries, result.rpcAvailable, result.rpcOverflow),
    ...(result.terminalTail ? { terminalTail: result.terminalTail } : {}),
    ...(budget ? { budget } : {}),
  };
  const summary: CdpProfileWindowSummary = { ...base, ...evaluateCdpProfileBudget(base) };
  state.completed.push(summary);

  const outDir = path.join(context.artifactsDir, 'cdp-profile');
  await mkdir(outDir, { recursive: true });
  const safeId = id.replace(/[^a-zA-Z0-9._-]/gu, '_');
  const summaryPath = path.join(outDir, `${safeId}-summary.json`);
  await writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  return { output: { action: CDP_PROFILE_ACTION, phase: 'end', summaryPath, ...summary } };
}

async function runCdpReport(
  state: CdpSessionState,
  context: ActionExecutionContext,
): Promise<ActionResult> {
  if (state.openWindows.size > 0) {
    throw new RecipeExecutionError(
      'harness',
      `${CDP_PROFILE_ACTION} phase=report called while window(s) still open: ${[...state.openWindows.keys()].join(', ')}`,
    );
  }
  if (state.completed.length === 0) {
    throw new RecipeExecutionError(
      'harness',
      `${CDP_PROFILE_ACTION} phase=report found no completed capture windows.`,
    );
  }
  const outDir = path.join(context.artifactsDir, 'cdp-profile');
  await mkdir(outDir, { recursive: true });
  const generatedAtIso = new Date().toISOString();
  const platform = (state.env.PLATFORM ?? 'ios').toLowerCase();
  const failed = state.completed.filter((w) => w.verdict === 'fail');
  const inconclusive = state.completed.filter((w) => w.verdict === 'inconclusive');
  const document = {
    generatedAtIso,
    platform,
    targetTitle: state.lastTargetTitle,
    verdict: inconclusive.length > 0 ? 'inconclusive' : failed.length > 0 ? 'fail' : 'pass',
    windows: state.completed,
  };
  const reportJsonPath = path.join(outDir, 'report.json');
  const reportHtmlPath = path.join(outDir, 'report.html');
  await writeFile(reportJsonPath, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  await writeFile(
    reportHtmlPath,
    renderCdpProfileHtmlReport(state.completed, {
      generatedAtIso,
      platform,
      targetTitle: state.lastTargetTitle,
    }),
    'utf8',
  );
  if (failed.length > 0 || inconclusive.length > 0) {
    const details = [
      ...failed.map((w) => `${w.id}: ${w.failures.map((f) => f.detail).join('; ')}`),
      ...inconclusive.map((w) => `${w.id} (inconclusive): ${w.inconclusiveReasons.join('; ')}`),
    ].join(' | ');
    throw new RecipeExecutionError(
      'subject',
      `CDP Hermes performance regression gate failed: ${details}`,
    );
  }
  return {
    output: {
      action: CDP_PROFILE_ACTION,
      phase: 'report',
      reportJsonPath,
      reportHtmlPath,
      ...document,
    },
  };
}

export function createCdpProfileSession(options: {
  env: NodeJS.ProcessEnv;
  dryRun?: boolean;
}): CdpProfileSession {
  const state: CdpSessionState = {
    env: options.env,
    openWindows: new Map(),
    completed: [],
  };

  return {
    handler: {
      action: CDP_PROFILE_ACTION,
      // Package code, not a recipe's: trusted like the runner's built-in actions.
      source: { kind: 'bundled', trust: 'trusted', name: '@farmslot/adapter-rn' },
      async execute(node, context) {
        const raw: Record<string, unknown> = { ...node };
        const phase = raw.phase;
        if (options.dryRun) {
          return {
            output: {
              action: CDP_PROFILE_ACTION,
              phase,
              dryRun: true,
              nodeId: context.nodeId,
              ...(phase === 'report' ? { verdict: 'pass' } : {}),
            },
          };
        }
        if (phase === 'start') return runCdpStart(state, raw, context);
        if (phase === 'end') return runCdpEnd(state, raw, context);
        if (phase === 'report') return runCdpReport(state, context);
        throw new RecipeExecutionError(
          'harness',
          `${CDP_PROFILE_ACTION} requires phase=start|end|report.`,
        );
      },
    },
    async close() {
      for (const active of state.openWindows.values()) {
        await active.capture.abort().catch((error) => {
          // Best-effort close teardown; avoid masking the recipe run outcome.
          console.warn(`[cdp-profile] close abort(${active.id}) failed: ${String(error)}`);
        });
      }
      state.openWindows.clear();
    },
  };
}
