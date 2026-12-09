import assert from 'node:assert/strict';
import test from 'node:test';

import type { TraceEvent } from '@farmslot/recipe-runner/runtime/cdp-trace';

import {
  assembleCpuProfileFromTraceEvents,
  evaluateCdpProfileBudget,
  renderCdpProfileHtmlReport,
  summarizeCpuProfile,
  summarizeJsLoopLags,
  summarizeRpcTelemetry,
  summarizeUiFramesFromTraceEvents,
} from '../src/cdp-profile-summary.js';

function sampleTraceEvents(): TraceEvent[] {
  return [
    { name: 'Profile', ph: 'P', ts: 1000, args: { data: { startTime: 1000 } } },
    {
      name: 'ProfileChunk',
      ph: 'P',
      ts: 1000,
      args: {
        data: {
          cpuProfile: {
            nodes: [
              {
                id: 1,
                callFrame: {
                  functionName: '(root)',
                  scriptId: '0',
                  url: '',
                  lineNumber: -1,
                  columnNumber: -1,
                },
                children: [2, 3],
              },
              {
                id: 2,
                callFrame: {
                  functionName: '(idle)',
                  scriptId: '0',
                  url: '',
                  lineNumber: -1,
                  columnNumber: -1,
                },
              },
              {
                id: 3,
                callFrame: {
                  functionName: 'renderRunsList',
                  scriptId: '1',
                  url: 'http://127.0.0.1:8181/index.bundle',
                  lineNumber: 120,
                  columnNumber: 4,
                },
                children: [4],
              },
              {
                id: 4,
                callFrame: {
                  functionName: 'parseUnifiedDiff',
                  scriptId: '1',
                  url: 'http://127.0.0.1:8181/index.bundle',
                  lineNumber: 410,
                  columnNumber: 8,
                },
              },
            ],
            samples: [2, 3, 4, 4, 2],
          },
          timeDeltas: [10_000, 15_000, 25_000, 30_000, 20_000],
        },
      },
    },
    // Distinct native iOS CADisplayLink frames (60Hz = 16667us apart)
    { name: 'CADisplayLink', ph: 'I', ts: 10_000 },
    { name: 'CADisplayLink', ph: 'I', ts: 26_667 },
    { name: 'CADisplayLink', ph: 'I', ts: 43_334 },
    { name: 'CADisplayLink', ph: 'I', ts: 60_001 },
  ];
}

test('assembleCpuProfileFromTraceEvents reconstructs ProfileChunk and ranks self/total hotspots', () => {
  const events = sampleTraceEvents();
  const profile = assembleCpuProfileFromTraceEvents(events);
  assert.ok(profile);
  assert.equal(profile.nodes.length, 4);
  assert.equal(profile.samples.length, 5);

  const summary = summarizeCpuProfile(profile, 5);
  assert.equal(summary.sampleCount, 5);
  assert.equal(summary.totalSampledMs, 100);
  assert.equal(summary.jsBusyMs, 70);
  assert.equal(summary.totalJsBusyPct, 70);
  assert.equal(summary.topHotspots[0]!.functionName, 'parseUnifiedDiff');
  assert.equal(summary.topHotspots[0]!.selfMs, 55);
  assert.equal(summary.topHotspots[1]!.functionName, 'renderRunsList');
  assert.equal(summary.topHotspots[1]!.selfMs, 15);
  assert.equal(summary.topHotspots[1]!.totalMs, 70);
});

test('summarizeUiFramesFromTraceEvents keeps CADisplayLink frames distinct from JS work', () => {
  const ui = summarizeUiFramesFromTraceEvents(sampleTraceEvents());
  assert.equal(ui.status, 'complete');
  assert.equal(ui.source, 'cadisplaylink');
  assert.equal(ui.frameCount, 3);
  assert.equal(ui.droppedFrames, 0);

  const absent = summarizeUiFramesFromTraceEvents([]);
  assert.equal(absent.status, 'unavailable');
  assert.equal(absent.source, 'unavailable');
  assert.ok(absent.unavailableReason);

  // React Native 0.88 emits paired BeginFrame/DrawFrame events keyed by frameSeqId
  const paired = summarizeUiFramesFromTraceEvents([
    { name: 'BeginFrame', ph: 'I', ts: 10_000, args: { frameSeqId: 1 } },
    { name: 'DrawFrame', ph: 'I', ts: 26_667, args: { frameSeqId: 1 } },
    { name: 'BeginFrame', ph: 'I', ts: 26_667, args: { frameSeqId: 2 } },
    { name: 'DrawFrame', ph: 'I', ts: 43_334, args: { frameSeqId: 2 } },
    { name: 'BeginFrame', ph: 'I', ts: 43_334, args: { frameSeqId: 3 } },
    { name: 'DrawFrame', ph: 'I', ts: 60_001, args: { frameSeqId: 3 } },
  ]);
  assert.equal(paired.status, 'complete');
  assert.equal(paired.source, 'cadisplaylink');
  assert.equal(paired.frameCount, 3);
  assert.equal(paired.droppedFrames, 0);

  // Hermes ProfileChunk emits `parent` links rather than `children` arrays
  const parentLinked = assembleCpuProfileFromTraceEvents([
    { name: 'Profile', ph: 'P', ts: 1000, args: { data: { startTime: 1000 } } },
    {
      name: 'ProfileChunk',
      ph: 'P',
      ts: 1000,
      args: {
        data: {
          cpuProfile: {
            nodes: [
              {
                id: 1,
                callFrame: {
                  functionName: '(root)',
                  scriptId: '0',
                  url: '',
                  lineNumber: -1,
                  columnNumber: -1,
                },
              },
              {
                id: 2,
                parent: 1,
                callFrame: {
                  functionName: 'outerFn',
                  scriptId: '1',
                  url: 'a.js',
                  lineNumber: 1,
                  columnNumber: 0,
                },
              },
              {
                id: 3,
                parent: 2,
                callFrame: {
                  functionName: 'innerFn',
                  scriptId: '1',
                  url: 'a.js',
                  lineNumber: 2,
                  columnNumber: 0,
                },
              },
            ],
            samples: [3],
          },
          timeDeltas: [20_000],
        },
      },
    },
  ]);
  assert.ok(parentLinked);
  const parentSummary = summarizeCpuProfile(parentLinked, 5);
  const outer = parentSummary.topHotspots.find((h) => h.functionName === 'outerFn');
  const inner = parentSummary.topHotspots.find((h) => h.functionName === 'innerFn');
  assert.equal(inner?.selfMs, 20);
  assert.equal(outer?.selfMs, 0);
  assert.equal(outer?.totalMs, 20);
});

test('evaluateCdpProfileBudget fails on JS stall or oversized list RPC and flags data-loss as inconclusive', () => {
  const jsLoop = summarizeJsLoopLags([2, 4, 8, 12, 320], 16);
  const rpcTelemetry = summarizeRpcTelemetry(
    [
      { kind: 'res', method: 'run.list', bytes: 250_000, at: 100 },
      { kind: 'event', method: 'resource.changed', bytes: 420, at: 110 },
    ],
    true,
  );
  assert.equal(jsLoop.maxStallMs, 320);
  assert.equal(rpcTelemetry.maxListResponseBytes, 250_000);

  const breached = evaluateCdpProfileBudget({
    id: 'runs-list',
    startedAtIso: '2026-12-09T00:00:00.000Z',
    endedAtIso: '2026-12-09T00:00:05.000Z',
    durationMs: 5000,
    uiFrames: summarizeUiFramesFromTraceEvents([]),
    jsLoop,
    jsProfile: {
      traceMode: 'tracing',
      coverage: 'complete',
      dataLossOccurred: false,
      overflow: false,
      sampleCount: 10,
      totalSampledMs: 100,
      jsBusyMs: 25,
      totalJsBusyPct: 25,
      topHotspots: [],
    },
    rpcTelemetry,
    budget: { max_js_stall_ms: 200, max_list_rpc_bytes: 150_000 },
  });
  assert.equal(breached.verdict, 'fail');
  assert.equal(breached.failures.length, 2);

  const overflowed = evaluateCdpProfileBudget({
    id: 'chat-stream',
    startedAtIso: '2026-12-09T00:00:00.000Z',
    endedAtIso: '2026-12-09T00:00:05.000Z',
    durationMs: 5000,
    uiFrames: summarizeUiFramesFromTraceEvents([]),
    jsLoop: summarizeJsLoopLags([1, 2, 3], 16),
    jsProfile: {
      traceMode: 'tracing',
      coverage: 'partial',
      dataLossOccurred: true,
      overflow: false,
      dataLossReason: 'Target reported dataLossOccurred=true.',
      sampleCount: 5,
      totalSampledMs: 50,
      jsBusyMs: 10,
      totalJsBusyPct: 20,
      topHotspots: [],
    },
    rpcTelemetry: summarizeRpcTelemetry([], true),
    budget: { max_js_stall_ms: 200 },
  });
  assert.equal(overflowed.verdict, 'inconclusive');
  assert.equal(overflowed.inconclusiveReasons.length, 1);

  // Configured budgets with missing/zero qualifying samples must fail closed as inconclusive.
  const unmeasured = evaluateCdpProfileBudget({
    id: 'warm-cache-runs',
    startedAtIso: '2026-12-09T00:00:00.000Z',
    endedAtIso: '2026-12-09T00:00:05.000Z',
    durationMs: 5000,
    uiFrames: summarizeUiFramesFromTraceEvents([]),
    jsLoop: summarizeJsLoopLags([1, 2, 3], 16),
    jsProfile: {
      traceMode: 'tracing',
      coverage: 'complete',
      dataLossOccurred: false,
      overflow: false,
      sampleCount: 5,
      totalSampledMs: 50,
      jsBusyMs: 5,
      totalJsBusyPct: 10,
      topHotspots: [],
    },
    rpcTelemetry: summarizeRpcTelemetry([], true),
    budget: {
      max_js_stall_ms: 200,
      max_list_rpc_bytes: 150_000,
      max_transition_ms: 300,
      min_sustained_fps: 50,
    },
  });
  assert.equal(unmeasured.verdict, 'inconclusive');
  assert.equal(unmeasured.inconclusiveReasons.length, 3);

  const missingP95Only = evaluateCdpProfileBudget({
    id: 'p95-only',
    title: 'P95 Only',
    startedAtIso: '2026-12-09T00:00:00.000Z',
    endedAtIso: '2026-12-09T00:00:05.000Z',
    durationMs: 5000,
    uiFrames: summarizeUiFramesFromTraceEvents([]),
    jsLoop: summarizeJsLoopLags([], 16),
    jsProfile: {
      traceMode: 'tracing',
      coverage: 'complete',
      dataLossOccurred: false,
      overflow: false,
      sampleCount: 5,
      totalSampledMs: 50,
      jsBusyMs: 5,
      totalJsBusyPct: 10,
      topHotspots: [],
    },
    rpcTelemetry: summarizeRpcTelemetry([], true),
    budget: { max_p95_lag_ms: 80 },
  });
  assert.equal(missingP95Only.verdict, 'inconclusive');
  assert.ok(missingP95Only.inconclusiveReasons.some((reason) => reason.includes('p95')));

  const html = renderCdpProfileHtmlReport(
    [
      {
        id: 'runs-list',
        title: 'Runs List',
        startedAtIso: '2026-12-09T00:00:00.000Z',
        endedAtIso: '2026-12-09T00:00:05.000Z',
        durationMs: 5000,
        uiFrames: summarizeUiFramesFromTraceEvents(sampleTraceEvents()),
        jsLoop: summarizeJsLoopLags([2, 3, 5], 16),
        jsProfile: {
          traceMode: 'tracing',
          coverage: 'complete',
          dataLossOccurred: false,
          overflow: false,
          ...summarizeCpuProfile(assembleCpuProfileFromTraceEvents(sampleTraceEvents())),
        },
        rpcTelemetry: summarizeRpcTelemetry(
          [{ kind: 'res', method: 'run.list', bytes: 42_000, at: 1 }],
          true,
        ),
        verdict: 'pass',
        inconclusiveReasons: [],
        failures: [],
      },
    ],
    { generatedAtIso: '2026-12-09T00:00:06.000Z', platform: 'ios', targetTitle: 'Hermes' },
  );
  assert.ok(html.includes('Hermes CDP Performance Report'));
  assert.ok(html.includes('parseUnifiedDiff'));
});

test('assembleCpuProfileFromTraceEvents scopes node IDs per profile stream without overwriting earlier stacks', () => {
  const events: Array<TraceEvent & { id?: string }> = [
    {
      name: 'ProfileChunk',
      cat: 'disabled-by-default-v8.cpu_profiler',
      pid: 1,
      tid: 10,
      id: '0x1',
      ts: 1_000,
      args: {
        data: {
          cpuProfile: {
            nodes: [
              { id: 1, callFrame: { functionName: '(root)', url: '' } },
              { id: 2, parent: 1, callFrame: { functionName: 'hotRuntimeA', url: 'a.js' } },
            ],
            samples: [2, 2],
          },
          timeDeltas: [5_000, 5_000],
        },
      },
    },
    {
      name: 'ProfileChunk',
      cat: 'disabled-by-default-v8.cpu_profiler',
      pid: 1,
      tid: 20,
      id: '0x2',
      ts: 11_000,
      args: {
        data: {
          cpuProfile: {
            nodes: [
              { id: 1, callFrame: { functionName: '(root)', url: '' } },
              { id: 2, parent: 1, callFrame: { functionName: 'hotRuntimeB', url: 'b.js' } },
            ],
            samples: [2],
          },
          timeDeltas: [4_000],
        },
      },
    },
  ];
  const profile = assembleCpuProfileFromTraceEvents(events);
  assert.ok(profile);
  const summary = summarizeCpuProfile(profile);
  const byName = new Map(summary.topHotspots.map((h) => [h.functionName, h.selfMs]));
  assert.equal(byName.get('hotRuntimeA'), 10);
  assert.equal(byName.get('hotRuntimeB'), 4);
});

test('require_run_list_rows ignores failed or empty run.list replies and require_event enforces live events', () => {
  const rpc = summarizeRpcTelemetry(
    [
      { kind: 'res', method: 'run.list', bytes: 120, at: 1, ok: false },
      { kind: 'res', method: 'run.list', bytes: 250, at: 2, ok: true, rowCount: 0 },
      { kind: 'res', method: 'fleet.status', bytes: 800, at: 3, ok: true },
    ],
    true,
  );
  assert.equal(rpc.runListRowResponseCount, 0);
  const inconclusive = evaluateCdpProfileBudget({
    id: 'runs-check',
    startedAtIso: '2026-12-09T00:00:00.000Z',
    endedAtIso: '2026-12-09T00:00:05.000Z',
    durationMs: 5000,
    uiFrames: summarizeUiFramesFromTraceEvents([]),
    jsLoop: summarizeJsLoopLags([2, 3], 16),
    jsProfile: {
      traceMode: 'tracing',
      coverage: 'complete',
      dataLossOccurred: false,
      overflow: false,
      sampleCount: 5,
      totalSampledMs: 50,
      jsBusyMs: 5,
      totalJsBusyPct: 10,
      topHotspots: [],
    },
    rpcTelemetry: rpc,
    budget: {
      max_list_rpc_bytes: 150_000,
      require_run_list_rows: true,
      require_event: 'native.session.delta',
    },
  });
  assert.equal(inconclusive.verdict, 'inconclusive');
  assert.equal(inconclusive.inconclusiveReasons.length, 2);

  const overflowedRpc = summarizeRpcTelemetry(
    [{ kind: 'res', method: 'run.list', bytes: 12_000, at: 1, ok: true, rowCount: 5 }],
    true,
    true,
  );
  const overflowCheck = evaluateCdpProfileBudget({
    id: 'overflow-check',
    startedAtIso: '2026-12-09T00:00:00.000Z',
    endedAtIso: '2026-12-09T00:00:05.000Z',
    durationMs: 5000,
    uiFrames: summarizeUiFramesFromTraceEvents([]),
    jsLoop: summarizeJsLoopLags([2, 3], 16),
    jsProfile: {
      traceMode: 'tracing',
      coverage: 'complete',
      dataLossOccurred: false,
      overflow: false,
      sampleCount: 5,
      totalSampledMs: 50,
      jsBusyMs: 5,
      totalJsBusyPct: 10,
      topHotspots: [],
    },
    rpcTelemetry: overflowedRpc,
    terminalTail: 'partial output without expected token',
    budget: {
      max_list_rpc_bytes: 150_000,
      require_run_list_rows: true,
      require_terminal_marker: 'PERF_CDP_BURST_MARKER',
    },
  });
  assert.equal(overflowCheck.verdict, 'inconclusive');
  assert.equal(overflowCheck.inconclusiveReasons.length, 2);
});
