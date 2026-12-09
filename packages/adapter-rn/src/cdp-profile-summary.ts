// Pure Hermes CDP trace & CPU profile analysis, separate UI/JS/RPC summaries,
// budget verdicts, and self-contained HTML report rendering.
import {
  type FrameMetricSummary,
  type FrameSample,
  lowestWindowedFps,
  type PerformanceSourceStatus,
  round,
  summarizeFrames,
  type TraceEvent,
} from '@farmslot/recipe-runner/runtime/cdp-trace';

export interface CpuProfileCallFrame {
  functionName: string;
  scriptId: string;
  url: string;
  lineNumber: number;
  columnNumber: number;
}

export interface CpuProfileNode {
  id: number;
  callFrame: CpuProfileCallFrame;
  hitCount?: number;
  parent?: number;
  children?: number[];
}

export interface CpuProfile {
  nodes: CpuProfileNode[];
  startTime: number;
  endTime: number;
  samples: number[];
  timeDeltas: number[];
}

export interface JsHotspotEntry {
  functionName: string;
  url: string;
  lineNumber: number;
  columnNumber: number;
  selfMs: number;
  selfPct: number;
  totalMs: number;
  totalPct: number;
  samples: number;
}

export interface JsLoopSampleSummary {
  status: PerformanceSourceStatus;
  sampleCount: number;
  intervalMs: number;
  p50LagMs: number | null;
  p95LagMs: number | null;
  maxStallMs: number | null;
  stallsOver50ms: number;
  stallsOver100ms: number;
  unavailableReason?: string;
}

export interface RpcMethodStats {
  count: number;
  totalBytes: number;
  maxBytes: number;
}

export interface RpcTelemetryEntry {
  kind: 'res' | 'event';
  method: string;
  bytes: number;
  at: number;
  ok?: boolean;
  rowCount?: number;
}

export interface RpcTelemetrySummary {
  status: PerformanceSourceStatus;
  overflow?: boolean;
  frameCount: number;
  listResponseCount: number;
  runListRowResponseCount: number;
  totalBytes: number;
  maxResponseBytes: number;
  maxListResponseBytes: number;
  maxRunListRowResponseBytes: number;
  byMethod: Record<string, RpcMethodStats>;
  unavailableReason?: string;
}

export interface UiFramesSummary {
  status: PerformanceSourceStatus;
  source: 'cadisplaylink' | 'trace-frame' | 'unavailable';
  frameCount: number;
  droppedFrames: number;
  p95FrameMs: number | null;
  lowestSustainedFps: number | null;
  summary?: FrameMetricSummary;
  unavailableReason?: string;
}

export interface JsProfileSummary {
  traceMode: 'tracing' | 'profiler' | 'unavailable';
  coverage: PerformanceSourceStatus;
  dataLossOccurred: boolean;
  overflow: boolean;
  dataLossReason?: string;
  sampleCount: number;
  totalSampledMs: number;
  jsBusyMs: number;
  totalJsBusyPct: number | null;
  topHotspots: JsHotspotEntry[];
  cpuProfilePath?: string;
  tracePath?: string;
}

export interface CdpProfileBudget {
  max_js_stall_ms?: number;
  max_p95_lag_ms?: number;
  max_list_rpc_bytes?: number;
  require_run_list_rows?: boolean;
  require_event?: string;
  require_terminal_marker?: string;
  max_transition_ms?: number;
  min_sustained_fps?: number;
  require_profile?: boolean;
}

export interface CdpProfileBudgetFailure {
  metric: string;
  limit: number;
  measured: number;
  detail: string;
}

export interface CdpProfileWindowSummary {
  id: string;
  title?: string;
  startedAtIso: string;
  endedAtIso: string;
  durationMs: number;
  transitionMs?: number;
  uiFrames: UiFramesSummary;
  jsLoop: JsLoopSampleSummary;
  jsProfile: JsProfileSummary;
  rpcTelemetry: RpcTelemetrySummary;
  terminalTail?: string;
  verdict: 'pass' | 'fail' | 'inconclusive';
  inconclusiveReasons: string[];
  failures: CdpProfileBudgetFailure[];
  budget?: CdpProfileBudget;
}

const IDLE_NAMES = new Set(['(idle)', '(program)', '(root)']);

interface ProfileMergeState {
  nodesById: Map<number, CpuProfileNode>;
  /** Per-profile local node ID -> globally unique remapped node ID to prevent multi-runtime collisions. */
  localToGlobalIds: Map<string, Map<number, number>>;
  nextGlobalId: number;
  samples: number[];
  timeDeltas: number[];
  startTime: number;
  endTime: number;
  sawProfileData: boolean;
}

function traceProfileKey(event: TraceEvent): string {
  const rawId: unknown = Reflect.get(event, 'id');
  const id = typeof rawId === 'string' || typeof rawId === 'number' ? String(rawId) : 'default';
  return `${event.pid ?? 0}:${event.tid ?? 0}:${id}`;
}

function mapProfileNodeId(acc: ProfileMergeState, profileKey: string, localId: number): number {
  let table = acc.localToGlobalIds.get(profileKey);
  if (!table) {
    table = new Map<number, number>();
    acc.localToGlobalIds.set(profileKey, table);
  }
  const existing = table.get(localId);
  if (existing !== undefined) return existing;
  const allocated = acc.nextGlobalId++;
  table.set(localId, allocated);
  return allocated;
}

function applyProfileChunkEvent(event: TraceEvent, acc: ProfileMergeState): void {
  const data = event.args?.data;
  if (!data || typeof data !== 'object') return;
  if (event.name === 'Profile') {
    const start = (data as { startTime?: number }).startTime;
    if (typeof start === 'number' && Number.isFinite(start))
      acc.startTime = Math.min(acc.startTime, start);
    acc.sawProfileData = true;
    return;
  }
  if (event.name !== 'ProfileChunk') return;
  const chunk = data as {
    cpuProfile?: { nodes?: CpuProfileNode[]; samples?: number[] };
    timeDeltas?: number[];
    startTime?: number;
  };
  acc.sawProfileData = true;
  if (typeof chunk.startTime === 'number' && Number.isFinite(chunk.startTime)) {
    acc.startTime = Math.min(acc.startTime, chunk.startTime);
  }
  if (typeof event.ts === 'number' && Number.isFinite(event.ts)) {
    acc.startTime = Math.min(acc.startTime, event.ts);
    acc.endTime = Math.max(acc.endTime, event.ts);
  }
  const profileKey = traceProfileKey(event);
  for (const node of chunk.cpuProfile?.nodes ?? []) {
    if (typeof node?.id !== 'number') continue;
    const mappedId = mapProfileNodeId(acc, profileKey, node.id);
    const mappedParent =
      typeof node.parent === 'number' ? mapProfileNodeId(acc, profileKey, node.parent) : undefined;
    const mappedChildren = node.children?.map((childId) =>
      mapProfileNodeId(acc, profileKey, childId),
    );
    acc.nodesById.set(mappedId, {
      ...node,
      id: mappedId,
      ...(mappedParent !== undefined ? { parent: mappedParent } : {}),
      ...(mappedChildren ? { children: mappedChildren } : {}),
    });
  }
  for (const s of chunk.cpuProfile?.samples ?? []) {
    if (typeof s === 'number') acc.samples.push(mapProfileNodeId(acc, profileKey, s));
  }
  for (const d of chunk.timeDeltas ?? []) {
    if (typeof d === 'number' && Number.isFinite(d)) acc.timeDeltas.push(Math.max(0, d));
  }
}

function normalizeProfileNodes(nodesById: Map<number, CpuProfileNode>): CpuProfileNode[] {
  const childIdsByParent = new Map<number, number[]>();
  for (const node of nodesById.values()) {
    if (typeof node.parent !== 'number') continue;
    const list = childIdsByParent.get(node.parent) ?? [];
    list.push(node.id);
    childIdsByParent.set(node.parent, list);
  }
  return [...nodesById.values()].map((node) => {
    const derived = childIdsByParent.get(node.id);
    if (!derived?.length) return node;
    return { ...node, children: [...new Set([...(node.children ?? []), ...derived])] };
  });
}

/**
 * Reconstruct a standard V8/Hermes `.cpuprofile` from streaming `Profile` + `ProfileChunk`
 * Chrome Trace events (emitted by RN Fusebox / Hermes `Tracing.dataCollected`).
 */
export function assembleCpuProfileFromTraceEvents(
  events: readonly TraceEvent[],
): CpuProfile | null {
  const acc: ProfileMergeState = {
    nodesById: new Map<number, CpuProfileNode>(),
    localToGlobalIds: new Map(),
    nextGlobalId: 1,
    samples: [],
    timeDeltas: [],
    startTime: Number.POSITIVE_INFINITY,
    endTime: 0,
    sawProfileData: false,
  };
  for (const event of events) applyProfileChunkEvent(event, acc);
  if (!acc.sawProfileData || acc.nodesById.size === 0) return null;
  const startTime = Number.isFinite(acc.startTime) ? acc.startTime : 0;
  const totalDeltaUs = acc.timeDeltas.reduce((sum, d) => sum + d, 0);
  const endTime = Math.max(acc.endTime, startTime + totalDeltaUs);
  return {
    nodes: normalizeProfileNodes(acc.nodesById),
    startTime,
    endTime,
    samples: acc.samples,
    timeDeltas: acc.timeDeltas,
  };
}

/** Rank top JS functions by self and inclusive (total) time from a `.cpuprofile`. */
export function summarizeCpuProfile(
  profile: CpuProfile | null,
  maxHotspots = 15,
): Pick<
  JsProfileSummary,
  'sampleCount' | 'totalSampledMs' | 'jsBusyMs' | 'totalJsBusyPct' | 'topHotspots'
> {
  if (!profile || profile.nodes.length === 0 || profile.samples.length === 0) {
    return {
      sampleCount: 0,
      totalSampledMs: 0,
      jsBusyMs: 0,
      totalJsBusyPct: null,
      topHotspots: [],
    };
  }
  const nodeMap = new Map<number, CpuProfileNode>();
  const parentMap = new Map<number, number>();
  for (const node of profile.nodes) {
    nodeMap.set(node.id, node);
    if (typeof node.parent === 'number') {
      parentMap.set(node.id, node.parent);
    }
    for (const childId of node.children ?? []) {
      parentMap.set(childId, node.id);
    }
  }

  const selfUs = new Map<
    string,
    { frame: CpuProfileCallFrame; selfUs: number; totalUs: number; samples: number }
  >();
  const keyFor = (f: CpuProfileCallFrame) =>
    `${f.functionName || '(anonymous)'}|${f.url || ''}|${f.lineNumber}|${f.columnNumber}`;
  const getBucket = (f: CpuProfileCallFrame) => {
    const key = keyFor(f);
    let bucket = selfUs.get(key);
    if (!bucket) {
      bucket = { frame: f, selfUs: 0, totalUs: 0, samples: 0 };
      selfUs.set(key, bucket);
    }
    return bucket;
  };

  let totalUs = 0;
  let busyUs = 0;
  const count = profile.samples.length;
  for (let i = 0; i < count; i += 1) {
    const nodeId = profile.samples[i]!;
    const deltaUs = Math.max(0, profile.timeDeltas[i] ?? 0);
    totalUs += deltaUs;
    const leaf = nodeMap.get(nodeId);
    if (!leaf) continue;
    const leafName = leaf.callFrame.functionName || '(anonymous)';
    if (!IDLE_NAMES.has(leafName)) busyUs += deltaUs;
    const leafBucket = getBucket(leaf.callFrame);
    leafBucket.selfUs += deltaUs;
    leafBucket.samples += 1;

    // Walk ancestors without double-counting recursive frames in one sample stack.
    const seenKeys = new Set<string>();
    let cursor: number | undefined = nodeId;
    while (cursor !== undefined) {
      const node = nodeMap.get(cursor);
      if (!node) break;
      const key = keyFor(node.callFrame);
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        getBucket(node.callFrame).totalUs += deltaUs;
      }
      cursor = parentMap.get(cursor);
    }
  }

  const totalSampledMs = round(totalUs / 1000);
  const jsBusyMs = round(busyUs / 1000);
  const totalJsBusyPct = totalUs > 0 ? round((busyUs / totalUs) * 100) : 0;

  const topHotspots: JsHotspotEntry[] = [...selfUs.values()]
    .filter((b) => !IDLE_NAMES.has(b.frame.functionName || ''))
    .sort((a, b) => b.selfUs - a.selfUs || b.totalUs - a.totalUs)
    .slice(0, maxHotspots)
    .map((b) => ({
      functionName: b.frame.functionName || '(anonymous)',
      url: b.frame.url || '',
      lineNumber: b.frame.lineNumber,
      columnNumber: b.frame.columnNumber,
      selfMs: round(b.selfUs / 1000),
      selfPct: totalUs > 0 ? round((b.selfUs / totalUs) * 100) : 0,
      totalMs: round(b.totalUs / 1000),
      totalPct: totalUs > 0 ? round((b.totalUs / totalUs) * 100) : 0,
      samples: b.samples,
    }));

  return { sampleCount: count, totalSampledMs, jsBusyMs, totalJsBusyPct, topHotspots };
}

function collectUiFrameTimings(events: readonly TraceEvent[]): {
  drawPairs: Array<{ beginUs: number; endUs: number }>;
  cadenceUs: number[];
  source: UiFramesSummary['source'];
} {
  const beginBySeq = new Map<number, number>();
  const drawPairs: Array<{ beginUs: number; endUs: number }> = [];
  const cadenceUs: number[] = [];
  let source: UiFramesSummary['source'] = 'unavailable';

  for (const event of events) {
    if (typeof event.ts !== 'number' || !Number.isFinite(event.ts)) continue;
    const name = event.name ?? '';
    const seq = typeof event.args?.frameSeqId === 'number' ? event.args.frameSeqId : undefined;
    if (name === 'BeginFrame') {
      source = 'cadisplaylink';
      if (seq !== undefined) beginBySeq.set(seq, event.ts);
      cadenceUs.push(event.ts);
    } else if (name === 'DrawFrame') {
      if (source === 'unavailable') source = 'trace-frame';
      const beginUs = seq !== undefined ? beginBySeq.get(seq) : undefined;
      if (beginUs !== undefined && event.ts >= beginUs)
        drawPairs.push({ beginUs, endUs: event.ts });
      else cadenceUs.push(event.ts);
    } else if (name === 'CADisplayLink' || name === 'RCTDisplayLink' || name === 'RNFrame') {
      source = 'cadisplaylink';
      cadenceUs.push(event.ts);
    } else if (name === 'BeginMainThreadFrame') {
      if (source === 'unavailable') source = 'trace-frame';
      cadenceUs.push(event.ts);
    }
  }
  return { drawPairs, cadenceUs, source };
}

function buildFrameSamples(
  drawPairs: Array<{ beginUs: number; endUs: number }>,
  cadenceUs: number[],
): FrameSample[] {
  const frameBudgetMs = 1000 / 60;
  const makeSample = (beginUs: number, endUs: number, cadenceInterval: boolean): FrameSample => {
    const startMs = beginUs / 1000;
    const endMs = endUs / 1000;
    const durMs = Math.max(0.1, endMs - startMs);
    return {
      startedAtEpochMs: startMs,
      completedAtEpochMs: endMs,
      durationMs: durMs,
      frameBudgetMs,
      overBudget: durMs > frameBudgetMs * 1.5,
      cadenceInterval,
    };
  };
  if (drawPairs.length >= 2) {
    drawPairs.sort((a, b) => a.beginUs - b.beginUs);
    return drawPairs.map((pair) => makeSample(pair.beginUs, pair.endUs, false));
  }
  if (cadenceUs.length >= 2) {
    cadenceUs.sort((a, b) => a - b);
    const out: FrameSample[] = [];
    for (let i = 1; i < cadenceUs.length; i += 1) {
      out.push(makeSample(cadenceUs[i - 1]!, cadenceUs[i]!, true));
    }
    return out;
  }
  return [];
}

/** Extract native UI frame timings (RN BeginFrame/DrawFrame or CADisplayLink) distinctly from JS work. */
export function summarizeUiFramesFromTraceEvents(events: readonly TraceEvent[]): UiFramesSummary {
  const { drawPairs, cadenceUs, source } = collectUiFrameTimings(events);
  const samples = buildFrameSamples(drawPairs, cadenceUs);
  if (samples.length === 0) {
    return {
      status: 'unavailable',
      source: 'unavailable',
      frameCount: cadenceUs.length + drawPairs.length,
      droppedFrames: 0,
      p95FrameMs: null,
      lowestSustainedFps: null,
      unavailableReason:
        'No native frame timing events (BeginFrame/DrawFrame/CADisplayLink) were emitted in this trace.',
    };
  }
  const summary = summarizeFrames(samples);
  const fps = lowestWindowedFps(samples, { windowMs: 500, maxGapMs: 100 });
  return {
    status: 'complete',
    source,
    frameCount: samples.length,
    droppedFrames: summary.overBudgetFrameCount ?? 0,
    p95FrameMs: summary.p95FrameMs ?? null,
    lowestSustainedFps: fps !== undefined ? round(fps) : null,
    summary,
  };
}

export {
  evaluateCdpProfileBudget,
  renderCdpProfileHtmlReport,
  summarizeJsLoopLags,
  summarizeRpcTelemetry,
} from './cdp-profile-report.js';
