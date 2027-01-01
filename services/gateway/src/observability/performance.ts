import { AsyncLocalStorage } from 'node:async_hooks';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';

import { Methods } from '@farmslot/protocol';
import {
  type ExecutionKind,
  HTTP_STATUS_CLASSES,
  type HttpStatusClass,
  performanceActionClass,
  PerformanceRecorder,
} from '@farmslot/protocol/performance';

/** Bounded RPC, HTTP and registered host-service method labels. */
export const GATEWAY_HTTP_METHODS = [
  'http.health',
  'http.metrics',
  'http.file',
  'http.native-workspace-file',
  'http.run-artifact',
  'http.run-bundle-import',
  'http.clip',
  'http.voice-transcribe',
  'http.github-identity',
  'http.auth-session',
  'http.webhook-github',
  'http.webhook-jira',
  'http.options',
  'http.ui',
  'http.other',
] as const;
const knownMethods = new Set<string>([...Object.values(Methods), ...GATEWAY_HTTP_METHODS]);
export const gatewayPerformance = new PerformanceRecorder('gateway', { methods: knownMethods });
interface RequestCost {
  method: string;
  metrics: PerformanceRecorder;
  bytes?: number;
  failed: boolean;
  exec: number;
  node: number;
  wait: number;
  lag: number;
  active: boolean;
}
export type ExecTally = Partial<Record<ExecutionKind, { calls: number; seconds: number }>>;
const executionTally = new AsyncLocalStorage<ExecTally>();

/**
 * A background request collects the same measurements the shared exec wrapper records. A tally
 * started inside another one keeps its own counts and also adds them to the outer tally when it
 * settles, so the outer measurement still covers everything its operation ran.
 */
export function withExecutionTally<T>(tally: ExecTally, operation: () => Promise<T>): Promise<T> {
  const outer = executionTally.getStore();
  const measured = executionTally.run(tally, operation);
  if (!outer) return measured;
  const addToOuter = () => {
    for (const [kind, { calls, seconds }] of Object.entries(tally) as Array<
      [ExecutionKind, { calls: number; seconds: number }]
    >) {
      const prior = outer[kind] ?? { calls: 0, seconds: 0 };
      outer[kind] = { calls: prior.calls + calls, seconds: prior.seconds + seconds };
    }
  };
  return measured.finally(addToOuter);
}

const current = new AsyncLocalStorage<RequestCost>();
const active = new Set<RequestCost>();
const loop = monitorEventLoopDelay({ resolution: 20 });
let sampling: ReturnType<typeof setInterval> | undefined;
export const LARGE_RPC_RESPONSE_BYTES_THRESHOLD = 512 * 1024;
export const LARGE_RPC_RESPONSE_WARN_INTERVAL_MS = 60_000;
const lastLargeResponseWarnAt = new Map<string, number>();

/** Test-only: reset per-method rate limiting for oversized RPC response warnings. */
export function resetLargeResponseWarningStateForTests(): void {
  lastLargeResponseWarnAt.clear();
}

/** The server owns sampling; closing a fixture server must release its timer. */
export function startPerformanceSampling(
  getActiveClients?: () => number,
  metrics: PerformanceRecorder = gatewayPerformance,
): () => void {
  if (sampling) return () => {};
  loop.enable();
  sampling = setInterval(() => {
    const lag = Number.isFinite(loop.max) ? loop.max / 1e9 : 0;
    metrics.observe('farmslot_event_loop_lag_seconds', {}, lag);
    for (const cost of active) cost.lag = Math.max(cost.lag, lag);
    loop.reset();
    const { rss, heapUsed } = process.memoryUsage();
    metrics.setGauge('farmslot_process_rss_bytes', {}, rss);
    metrics.setGauge('farmslot_process_heap_used_bytes', {}, heapUsed);
    if (getActiveClients) {
      metrics.setGauge('farmslot_ws_clients_active', {}, Math.max(0, getActiveClients()));
    }
  }, 1000);
  sampling.unref();
  return () => {
    clearInterval(sampling);
    sampling = undefined;
    loop.disable();
  };
}
function createRequestCost(method: string, metrics: PerformanceRecorder): RequestCost {
  const cost: RequestCost = {
    method,
    metrics,
    failed: false,
    exec: 0,
    node: 0,
    wait: 0,
    lag: 0,
    active: true,
  };
  active.add(cost);
  return cost;
}

function finishRequestCost(
  cost: RequestCost,
  started: number,
  transport: 'rpc' | 'http',
  statusClass?: HttpStatusClass,
): void {
  if (!cost.active) return;
  cost.active = false;
  active.delete(cost);
  const { method, metrics } = cost;
  const duration = (performance.now() - started) / 1000;
  // Streams have no action budget; older Doctor clients skip unfamiliar histograms without one.
  const labels =
    transport === 'rpc' ? { method, action_class: performanceActionClass(method) } : { method };
  metrics.observe(
    transport === 'rpc' ? 'farmslot_rpc_duration_seconds' : 'farmslot_http_duration_seconds',
    labels,
    duration,
  );
  if (transport === 'rpc') {
    if (cost.bytes !== undefined)
      metrics.observe('farmslot_rpc_response_bytes', labels, cost.bytes);
    if (cost.failed) metrics.increment('farmslot_rpc_errors_total', labels);
  } else {
    metrics.increment('farmslot_http_requests_total', { ...labels, status_class: statusClass });
  }
  metrics.observe('farmslot_event_loop_lag_seconds', labels, cost.lag);
  if (duration > 2)
    console.warn(
      `[performance] slow ${transport.toUpperCase()}`,
      JSON.stringify({
        method: knownMethods.has(method) ? method : '_unknown',
        outcome: cost.failed ? 'error' : 'ok',
        seconds: duration,
        bytes: cost.bytes,
        execSeconds: cost.exec,
        nodeSeconds: cost.node,
        nodeWaitSeconds: cost.wait,
        loopLagSeconds: cost.lag,
      }),
    );
}

export async function measureGatewayRequest<T>(
  method: string,
  operation: () => Promise<T>,
  metrics = gatewayPerformance,
): Promise<T> {
  const cost = createRequestCost(method, metrics);
  const started = performance.now();
  return current.run(cost, async () => {
    try {
      return await operation();
    } catch (error) {
      cost.failed = true;
      throw error;
    } finally {
      finishRequestCost(cost, started, 'rpc');
    }
  });
}

export type GatewayHttpMethod = (typeof GATEWAY_HTTP_METHODS)[number];

/** The dispatch branch owns its route name; no request URLs enter metric labels. */
export function recordGatewayHttpRoute(method: GatewayHttpMethod): void {
  const cost = current.getStore();
  if (cost?.active && cost.method.startsWith('http.')) cost.method = method;
}

/** One ingress owner for HTTP/TLS, including auth refusals, streams and early disconnects. */
export function measureGatewayHttpRequest(
  res: ServerResponse,
  operation: () => void,
  metrics = gatewayPerformance,
): void {
  const cost = createRequestCost('http.other', metrics);
  const started = performance.now();
  const complete = (aborted: boolean) => {
    res.off('finish', onFinish);
    res.off('close', onClose);
    cost.failed = aborted || res.statusCode >= 400;
    const statusClass = aborted
      ? 'aborted'
      : res.statusCode >= 100 && res.statusCode < 600
        ? HTTP_STATUS_CLASSES[Math.floor(res.statusCode / 100) - 1]
        : 'other';
    finishRequestCost(cost, started, 'http', statusClass);
  };
  const onFinish = () => complete(false);
  const onClose = () => complete(!res.writableFinished);
  res.once('finish', onFinish);
  res.once('close', onClose);
  current.run(cost, () => {
    try {
      operation();
    } catch (error) {
      complete(true);
      throw error;
    }
  });
}
/** Work a request starts without awaiting is background work, not part of the request's cost. */
export function outsideGatewayRequest<T>(operation: () => T): T {
  return current.exit(operation);
}
export function recordGatewayResponse(bytes: number, ok: boolean, nowMs = Date.now()): void {
  const cost = current.getStore();
  if (!cost?.active) return;
  cost.bytes = bytes;
  cost.failed = !ok;
  if (bytes > LARGE_RPC_RESPONSE_BYTES_THRESHOLD) {
    const safeMethod = knownMethods.has(cost.method) ? cost.method : '_unknown';
    const lastWarnedAt = lastLargeResponseWarnAt.get(safeMethod);
    if (lastWarnedAt === undefined || nowMs - lastWarnedAt >= LARGE_RPC_RESPONSE_WARN_INTERVAL_MS) {
      lastLargeResponseWarnAt.set(safeMethod, nowMs);
      console.warn(
        '[performance] large RPC response',
        JSON.stringify({
          method: safeMethod,
          responseBytes: bytes,
          ok,
          thresholdBytes: LARGE_RPC_RESPONSE_BYTES_THRESHOLD,
        }),
      );
    }
  }
}

export function recordGatewayBroadcast(
  event: string,
  bytes: number,
  frames = 1,
  metrics: PerformanceRecorder = gatewayPerformance,
): void {
  if (frames <= 0) return;
  const labels = { event };
  metrics.increment('farmslot_ws_broadcast_frames_total', labels, frames);
  metrics.increment('farmslot_ws_broadcast_bytes_total', labels, bytes);
}
export function executionKind(executable: string, argv: readonly string[] = []): ExecutionKind {
  const name = path.basename(executable);
  if (name === 'git' || name === 'tmux' || name === 'ssh' || name === 'node') return name;
  if (name === 'bash' || name === 'sh' || name === 'zsh') {
    const declared =
      argv[0] === '-c'
        ? argv[1]?.match(/^\s*(?:command\s+)?(git|tmux|ssh|node)(?:\s|$)/)?.[1]
        : undefined;
    if (declared === 'git' || declared === 'tmux' || declared === 'ssh' || declared === 'node')
      return declared;
    return 'shell';
  }
  return 'other';
}
const hostOperation = new AsyncLocalStorage<string>();
const hostMethod = (operation: string) => `host:${operation}`;

/**
 * Host-service operation names (src/host-services) the exec and node counters may carry as their
 * method. An unregistered name reads as `_unknown`, like an unknown RPC method.
 */
export function registerHostOperations(operations: Iterable<string>): void {
  for (const operation of operations) knownMethods.add(hostMethod(operation));
}

/**
 * Commands a host service starts inside `run` and outside any RPC are counted under that
 * operation instead of the anonymous `_background`. Inside an RPC they stay the RPC's cost.
 */
export function withHostOperation<T>(operation: string, run: () => T): T {
  return hostOperation.run(operation, run);
}

/** Commands another process ran for a host operation (the background child's tally). */
export function recordHostOperationExec(
  operation: string,
  tally: ExecTally,
  cost = current.getStore(),
): void {
  const metrics = cost?.metrics ?? gatewayPerformance;
  const method = cost?.active ? cost.method : hostMethod(operation);
  for (const [kind, { calls, seconds }] of Object.entries(tally) as Array<
    [ExecutionKind, { calls: number; seconds: number }]
  >) {
    const labels = { method, kind };
    metrics.increment('farmslot_exec_calls_total', labels, calls);
    metrics.increment('farmslot_exec_seconds_total', labels, seconds);
    if (cost?.active) cost.exec += seconds;
  }
}

/** IPC replies retain the initiating RPC's attribution until that RPC has ended. */
export function captureHostOperationExec(operation: string): (tally: ExecTally) => void {
  const cost = current.getStore();
  return (tally) => recordHostOperationExec(operation, tally, cost);
}

export function measureManagedOperation<T>(
  type: 'exec' | 'node' | 'wait',
  kind: ExecutionKind,
  operation: () => Promise<T>,
): Promise<T> {
  const cost = current.getStore();
  const operationName = hostOperation.getStore();
  const tally = executionTally.getStore();
  const metrics = cost?.metrics ?? gatewayPerformance;
  const start = performance.now();
  const finish = () => {
    const method = cost?.active
      ? cost.method
      : operationName
        ? hostMethod(operationName)
        : '_background';
    const labels = { method, kind };
    const elapsed = (performance.now() - start) / 1000;
    if (type === 'exec' && tally) {
      const prior = tally[kind] ?? { calls: 0, seconds: 0 };
      tally[kind] = { calls: prior.calls + 1, seconds: prior.seconds + elapsed };
    }
    if (type !== 'wait')
      metrics.increment(
        type === 'exec' ? 'farmslot_exec_calls_total' : 'farmslot_node_calls_total',
        labels,
      );
    metrics.increment(
      type === 'exec'
        ? 'farmslot_exec_seconds_total'
        : type === 'node'
          ? 'farmslot_node_seconds_total'
          : 'farmslot_node_wait_seconds_total',
      labels,
      elapsed,
    );
    if (cost?.active) cost[type === 'exec' ? 'exec' : type === 'node' ? 'node' : 'wait'] += elapsed;
  };
  try {
    const request = operation();
    // Observe both settlements; the original Promise retains its rejection and scheduling.
    void request.then(finish, finish);
    return request;
  } catch (error) {
    finish();
    throw error;
  }
}
