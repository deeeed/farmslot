// Metro CDP capture session for Hermes streaming Tracing (`Tracing.start`/`Tracing.dataCollected`)
// with automatic `Profiler` fallback, bounded gzip trace output, and JS event-loop + RPC sampling.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { TraceEvent } from '@farmslot/recipe-runner/runtime/cdp-trace';

import {
  assembleCpuProfileFromTraceEvents,
  type CpuProfile,
  type RpcTelemetryEntry,
} from './cdp-profile-summary.js';
import {
  type CdpRpcSocket,
  createBoundedGzipTraceWriter,
  discoverMetroCdpTarget,
  type GzipTraceWriter,
  openCdpSocket,
} from './cdp-profile-transport.js';

export {
  discoverMetroCdpTarget,
  type MetroCdpTarget,
  resolveMetroOrigins,
  symbolicateHotspotsWithMetro,
} from './cdp-profile-transport.js';

const MAX_TRACE_BYTES = 32 * 1024 * 1024;
const MAX_TRACE_EVENTS = 250_000;
const TRACE_CATEGORIES = [
  'disabled-by-default-v8.cpu_profiler',
  'disabled-by-default-devtools.timeline.frame',
];
const RETAINED_TRACE_NAMES = new Set([
  'Profile',
  'ProfileChunk',
  'BeginFrame',
  'DrawFrame',
  'CADisplayLink',
  'RCTDisplayLink',
  'RNFrame',
  'BeginMainThreadFrame',
]);

function isRequestedTraceEvent(event: TraceEvent): boolean {
  if (event.ph === 'M') return true;
  if (event.name && RETAINED_TRACE_NAMES.has(event.name)) return true;
  const cat = typeof event.cat === 'string' ? event.cat : '';
  return (
    cat.includes('v8.cpu_profiler') ||
    cat.includes('devtools.timeline.frame') ||
    cat.includes('__metadata')
  );
}

export interface CdpWindowCaptureResult {
  targetTitle?: string;
  traceMode: 'tracing' | 'profiler' | 'unavailable';
  dataLossOccurred: boolean;
  overflow: boolean;
  dataLossReason?: string;
  cpuProfile: CpuProfile | null;
  retainedTraceEvents: TraceEvent[];
  cpuProfilePath?: string;
  tracePath?: string;
  jsLoopLagsMs: number[];
  jsLoopIntervalMs: number;
  rpcEntries: RpcTelemetryEntry[];
  rpcAvailable: boolean;
  rpcOverflow: boolean;
  terminalTail: string;
}

export interface ActiveCdpCapture {
  stop(): Promise<CdpWindowCaptureResult>;
  abort(): Promise<void>;
}

const MAX_IN_APP_SAMPLER_DURATION_MS = 120_000;
const MAX_IN_APP_SAMPLER_SAMPLES = 8_000;

async function startRuntimeObserver(
  socket: CdpRpcSocket,
  captureId: string,
  intervalMs: number,
): Promise<void> {
  const expr = `(() => {
    const store = globalThis.__FARMSLOT_CDP_SAMPLERS__ || (globalThis.__FARMSLOT_CDP_SAMPLERS__ = {});
    const rpcRing = Array.isArray(globalThis.__FARMSLOT_RPC_TELEMETRY__) ? globalThis.__FARMSLOT_RPC_TELEMETRY__ : null;
    const now0 = Date.now();
    const state = {
      lags: [],
      last: now0,
      startedAt: now0,
      intervalMs: ${intervalMs},
      rpcStartAt: now0,
      rpcStartSeq: typeof globalThis.__FARMSLOT_RPC_TELEMETRY_SEQ__ === 'number' ? globalThis.__FARMSLOT_RPC_TELEMETRY_SEQ__ : 0,
      rpcAvailable: rpcRing !== null,
      terminalCharsStart: typeof globalThis.__FARMSLOT_TERMINAL_CHARS__ === 'number' ? globalThis.__FARMSLOT_TERMINAL_CHARS__ : 0,
    };
    state.timer = setInterval(() => {
      const now = Date.now();
      if (now - state.startedAt > ${MAX_IN_APP_SAMPLER_DURATION_MS} || state.lags.length >= ${MAX_IN_APP_SAMPLER_SAMPLES}) {
        clearInterval(state.timer);
        delete store[${JSON.stringify(captureId)}];
        return;
      }
      const lag = Math.max(0, now - state.last - state.intervalMs);
      state.lags.push(lag);
      state.last = now;
    }, ${intervalMs});
    store[${JSON.stringify(captureId)}] = state;
    return true;
  })()`;
  await socket.call('Runtime.enable').catch((error) => {
    // Some Hermes inspector proxies already expose Runtime.evaluate without Runtime.enable.
    console.warn(`[cdp-profile] Runtime.enable skipped: ${String(error)}`);
  });
  await socket.call('Runtime.evaluate', { expression: expr, returnByValue: true });
}

async function stopRuntimeObserver(
  socket: CdpRpcSocket,
  captureId: string,
): Promise<{
  lagsMs: number[];
  rpcEntries: RpcTelemetryEntry[];
  rpcAvailable: boolean;
  rpcOverflow: boolean;
  terminalTail: string;
}> {
  const expr = `(() => {
    const store = globalThis.__FARMSLOT_CDP_SAMPLERS__;
    const state = store && store[${JSON.stringify(captureId)}];
    if (!state) return { lags: [], rpcEntries: [], rpcAvailable: false, rpcOverflow: false, terminalTail: '' };
    clearInterval(state.timer);
    delete store[${JSON.stringify(captureId)}];
    const rpcRing = Array.isArray(globalThis.__FARMSLOT_RPC_TELEMETRY__) ? globalThis.__FARMSLOT_RPC_TELEMETRY__ : null;
    const rpcSeqNow = typeof globalThis.__FARMSLOT_RPC_TELEMETRY_SEQ__ === 'number' ? globalThis.__FARMSLOT_RPC_TELEMETRY_SEQ__ : 0;
    const rpcEntries = rpcRing
      ? rpcRing.filter((e) => e && (typeof e.seq === 'number' ? e.seq > state.rpcStartSeq : e.at >= state.rpcStartAt))
      : [];
    const oldestSeq = rpcRing && rpcRing.length > 0 && typeof rpcRing[0]?.seq === 'number' ? rpcRing[0].seq : rpcSeqNow;
    const rpcOverflow = rpcSeqNow > state.rpcStartSeq && oldestSeq > state.rpcStartSeq + 1;
    const fullTail = typeof globalThis.__FARMSLOT_TERMINAL_TAIL__ === 'string' ? globalThis.__FARMSLOT_TERMINAL_TAIL__ : '';
    const charsNow = typeof globalThis.__FARMSLOT_TERMINAL_CHARS__ === 'number' ? globalThis.__FARMSLOT_TERMINAL_CHARS__ : fullTail.length;
    const retainedStart = Math.max(0, charsNow - fullTail.length);
    const terminalTail = charsNow <= state.terminalCharsStart ? '' : fullTail.slice(Math.max(0, state.terminalCharsStart - retainedStart));
    return { lags: state.lags, rpcEntries, rpcAvailable: rpcRing !== null || state.rpcAvailable, rpcOverflow, terminalTail };
  })()`;
  const res = (await socket.call('Runtime.evaluate', {
    expression: expr,
    returnByValue: true,
  })) as {
    result?: {
      value?: {
        lags?: number[];
        rpcEntries?: RpcTelemetryEntry[];
        rpcAvailable?: boolean;
        rpcOverflow?: boolean;
        terminalTail?: string;
      };
    };
  };
  const val = res?.result?.value;
  return {
    lagsMs: Array.isArray(val?.lags) ? val.lags : [],
    rpcEntries: Array.isArray(val?.rpcEntries) ? val.rpcEntries : [],
    rpcAvailable: val?.rpcAvailable === true,
    rpcOverflow: val?.rpcOverflow === true,
    terminalTail: typeof val?.terminalTail === 'string' ? val.terminalTail : '',
  };
}

async function startTracingOrFallback(
  socket: CdpRpcSocket,
  platform: string,
  samplingIntervalUs: number,
): Promise<{ traceMode: 'tracing' | 'profiler' | 'unavailable'; fallbackReason?: string }> {
  const tracingParams: Record<string, unknown> = {
    categories: TRACE_CATEGORIES.join(','),
    transferMode: 'ReportEvents',
    ...(platform === 'ios' ? { unstable_frameRecordingEnabled: true } : {}),
  };
  try {
    await socket.call('Tracing.start', tracingParams, 15_000);
    return { traceMode: 'tracing' };
  } catch (iosErr) {
    if (platform === 'ios') {
      try {
        await socket.call(
          'Tracing.start',
          { categories: TRACE_CATEGORIES.join(','), transferMode: 'ReportEvents' },
          15_000,
        );
        return { traceMode: 'tracing' };
      } catch (retryErr) {
        return startProfilerFallback(socket, samplingIntervalUs, retryErr ?? iosErr);
      }
    }
    return startProfilerFallback(socket, samplingIntervalUs, iosErr);
  }
}

async function startProfilerFallback(
  socket: CdpRpcSocket,
  samplingIntervalUs: number,
  tracingErr: unknown,
): Promise<{ traceMode: 'profiler' | 'unavailable'; fallbackReason: string }> {
  const tracingMsg = tracingErr instanceof Error ? tracingErr.message : String(tracingErr);
  try {
    await socket.call('Profiler.enable', {}, 10_000);
    await socket
      .call('Profiler.setSamplingInterval', { interval: samplingIntervalUs }, 5_000)
      .catch((error) => {
        // Sampling interval tuning is optional; Profiler.start uses the runtime default if unsupported.
        console.warn(`[cdp-profile] Profiler.setSamplingInterval skipped: ${String(error)}`);
      });
    await socket.call('Profiler.start', {}, 10_000);
    return {
      traceMode: 'profiler',
      fallbackReason: `Tracing.start unavailable (${tracingMsg}); used Profiler.start fallback.`,
    };
  } catch (profilerErr) {
    const profMsg = profilerErr instanceof Error ? profilerErr.message : String(profilerErr);
    return {
      traceMode: 'unavailable',
      fallbackReason: `Both Tracing.start (${tracingMsg}) and Profiler.start (${profMsg}) failed.`,
    };
  }
}

interface CaptureStopContext {
  id: string;
  captureKey: string;
  socket: CdpRpcSocket;
  targetTitle?: string;
  traceMode: 'tracing' | 'profiler' | 'unavailable';
  fallbackReason?: string;
  loopIntervalMs: number;
  traceWriter?: GzipTraceWriter;
  tracePath: string;
  cpuProfilePath: string;
  retainedTraceEvents: TraceEvent[];
  completePromise: Promise<void>;
  getDataLoss: () => boolean;
  cleanupListeners: () => void;
}

async function finalizeMetroCdpCapture(ctx: CaptureStopContext): Promise<CdpWindowCaptureResult> {
  let cpuProfile: CpuProfile | null = null;
  let writtenTracePath: string | undefined;
  let writtenCpuPath: string | undefined;
  let overflow = false;
  let writerFinished = false;
  let dataLossReason = ctx.fallbackReason;
  try {
    const observer = await stopRuntimeObserver(ctx.socket, ctx.captureKey).catch(() => ({
      lagsMs: [] as number[],
      rpcEntries: [] as RpcTelemetryEntry[],
      rpcAvailable: false,
      rpcOverflow: false,
      terminalTail: '',
    }));
    if (ctx.traceMode === 'tracing') {
      await ctx.socket.call('Tracing.end', {}, 15_000);
      let completeTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          ctx.completePromise,
          new Promise<void>((_, reject) => {
            completeTimer = setTimeout(
              () => reject(new Error('Tracing.tracingComplete timed out')),
              15_000,
            );
          }),
        ]);
      } finally {
        if (completeTimer) clearTimeout(completeTimer);
      }
      if (ctx.traceWriter) {
        overflow = ctx.traceWriter.overflow;
        await ctx.traceWriter.finish();
        writerFinished = true;
        writtenTracePath = ctx.tracePath;
      }
      cpuProfile = assembleCpuProfileFromTraceEvents(ctx.retainedTraceEvents);
      if (cpuProfile) {
        await writeFile(ctx.cpuProfilePath, `${JSON.stringify(cpuProfile)}\n`, 'utf8');
        writtenCpuPath = ctx.cpuProfilePath;
      }
    } else if (ctx.traceMode === 'profiler') {
      const stopped = (await ctx.socket.call('Profiler.stop', {}, 25_000)) as {
        profile?: CpuProfile;
      };
      cpuProfile = stopped?.profile ?? null;
      if (cpuProfile) {
        await writeFile(ctx.cpuProfilePath, `${JSON.stringify(cpuProfile)}\n`, 'utf8');
        writtenCpuPath = ctx.cpuProfilePath;
      }
    }
    const dataLossOccurred = ctx.getDataLoss();
    if (overflow) {
      dataLossReason = `Trace exceeded ${Math.round(MAX_TRACE_BYTES / (1024 * 1024))} MiB / ${Math.round(MAX_TRACE_EVENTS / 1000)}k-event cap; trailing trace events were dropped.`;
    } else if (dataLossOccurred) {
      dataLossReason = 'Target runtime reported Tracing.tracingComplete dataLossOccurred=true.';
    }
    return {
      targetTitle: ctx.targetTitle,
      traceMode: ctx.traceMode,
      dataLossOccurred,
      overflow,
      dataLossReason,
      cpuProfile,
      retainedTraceEvents: ctx.retainedTraceEvents,
      cpuProfilePath: writtenCpuPath,
      tracePath: writtenTracePath,
      jsLoopLagsMs: observer.lagsMs,
      jsLoopIntervalMs: ctx.loopIntervalMs,
      rpcEntries: observer.rpcEntries,
      rpcAvailable: observer.rpcAvailable,
      rpcOverflow: observer.rpcOverflow,
      terminalTail: observer.terminalTail,
    };
  } finally {
    if (ctx.traceWriter && !writerFinished) ctx.traceWriter.destroy();
    ctx.cleanupListeners();
    ctx.socket.close();
  }
}

export async function startMetroCdpCapture(options: {
  id: string;
  metroPort: string;
  artifactsDir: string;
  platform: string;
  origin?: string;
  targetId?: string;
  appIdHint?: string;
  samplingIntervalUs?: number;
  loopSampleIntervalMs?: number;
}): Promise<ActiveCdpCapture> {
  const samplingIntervalUs = options.samplingIntervalUs ?? 500;
  const loopIntervalMs = options.loopSampleIntervalMs ?? 16;
  const { target, origin } = await discoverMetroCdpTarget(options.metroPort, {
    origin: options.origin,
    targetId: options.targetId,
    appIdHint: options.appIdHint,
  });
  const outDir = path.join(options.artifactsDir, 'cdp-profile');
  await mkdir(outDir, { recursive: true });
  const safeId = options.id.replace(/[^a-zA-Z0-9._-]/gu, '_');
  const tracePath = path.join(outDir, `${safeId}-trace.json.gz`);
  const cpuProfilePath = path.join(outDir, `${safeId}.cpuprofile`);
  const captureKey = `${safeId}-${Date.now()}`;

  const socket = await openCdpSocket(target.webSocketDebuggerUrl!, origin);
  const retainedTraceEvents: TraceEvent[] = [];
  let traceWriter: GzipTraceWriter | undefined;
  let dataLossOccurred = false;
  let completeResolve: (() => void) | undefined;
  const completePromise = new Promise<void>((resolve) => {
    completeResolve = resolve;
  });

  const offData = socket.on('Tracing.dataCollected', (params) => {
    if (!Array.isArray(params.value) || !traceWriter) return;
    for (const raw of params.value) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const event = raw as TraceEvent;
      // Ignore unrequested React DEV UserTiming/TimeStamp spam so it cannot crowd out
      // requested Hermes CPU ProfileChunk and native frame events.
      if (!isRequestedTraceEvent(event)) continue;
      if (!traceWriter.writeEvent(event)) continue;
      if (event.name && RETAINED_TRACE_NAMES.has(event.name)) retainedTraceEvents.push(event);
    }
  });
  const offComplete = socket.on('Tracing.tracingComplete', (params) => {
    dataLossOccurred = params.dataLossOccurred === true;
    completeResolve?.();
  });

  let observerInstalled = false;
  let started: Awaited<ReturnType<typeof startTracingOrFallback>>;
  try {
    await startRuntimeObserver(socket, captureKey, loopIntervalMs);
    observerInstalled = true;
    started = await startTracingOrFallback(socket, options.platform, samplingIntervalUs);
    if (started.traceMode === 'tracing') {
      traceWriter = createBoundedGzipTraceWriter(tracePath, MAX_TRACE_BYTES, MAX_TRACE_EVENTS);
    }
  } catch (error) {
    if (observerInstalled) {
      await stopRuntimeObserver(socket, captureKey).catch((cleanupError) => {
        console.warn(
          `[cdp-profile] startup cleanup stopRuntimeObserver failed: ${String(cleanupError)}`,
        );
      });
    }
    offData();
    offComplete();
    socket.close();
    throw error;
  }

  let finished = false;
  return {
    async stop() {
      if (finished) throw new Error(`CDP capture ${options.id} already stopped.`);
      finished = true;
      return finalizeMetroCdpCapture({
        id: options.id,
        captureKey,
        socket,
        targetTitle: target.title ?? target.appId,
        traceMode: started.traceMode,
        fallbackReason: started.fallbackReason,
        loopIntervalMs,
        traceWriter,
        tracePath,
        cpuProfilePath,
        retainedTraceEvents,
        completePromise,
        getDataLoss: () => dataLossOccurred,
        cleanupListeners: () => {
          offData();
          offComplete();
        },
      });
    },
    async abort() {
      if (finished) return;
      finished = true;
      const warnCleanup = (step: string) => (error: unknown) => {
        // Best-effort abort cleanup when a capture window closes early or the target disconnected.
        console.warn(`[cdp-profile] abort ${step} failed: ${String(error)}`);
      };
      await stopRuntimeObserver(socket, captureKey).catch(warnCleanup('stopRuntimeObserver'));
      if (started.traceMode === 'tracing') {
        await socket.call('Tracing.end', {}, 3_000).catch(warnCleanup('Tracing.end'));
      } else if (started.traceMode === 'profiler') {
        await socket.call('Profiler.stop', {}, 3_000).catch(warnCleanup('Profiler.stop'));
      }
      if (traceWriter) traceWriter.destroy();
      offData();
      offComplete();
      socket.close();
    },
  };
}
