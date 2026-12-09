import { Methods } from '@farmslot/protocol';

export interface DevRpcTelemetryEntry {
  kind: 'res' | 'event';
  method: string;
  bytes: number;
  at: number;
  ok?: boolean;
  rowCount?: number;
}

const MAX_DEV_RPC_TELEMETRY_ENTRIES = 1024;
const MAX_DEV_TERMINAL_TAIL_CHARS = 2048;

interface DevTelemetryHost {
  __FARMSLOT_RPC_TELEMETRY__?: DevRpcTelemetryEntry[];
  __FARMSLOT_RPC_TELEMETRY_DROPPED__?: number;
  __FARMSLOT_TERMINAL_TAIL__?: string;
}

if (typeof __DEV__ !== 'undefined' && __DEV__) {
  const host = globalThis as DevTelemetryHost;
  if (!Array.isArray(host.__FARMSLOT_RPC_TELEMETRY__)) {
    host.__FARMSLOT_RPC_TELEMETRY__ = [];
  }
  if (typeof host.__FARMSLOT_RPC_TELEMETRY_DROPPED__ !== 'number') {
    host.__FARMSLOT_RPC_TELEMETRY_DROPPED__ = 0;
  }
  if (typeof host.__FARMSLOT_TERMINAL_TAIL__ !== 'string') {
    host.__FARMSLOT_TERMINAL_TAIL__ = '';
  }
}

export function recordDevRpcTelemetry(
  kind: 'res' | 'event',
  method: string,
  bytes: number,
  meta?: { ok?: boolean; rowCount?: number },
): void {
  if (typeof __DEV__ === 'undefined' || !__DEV__) return;
  const host = globalThis as DevTelemetryHost;
  let ring = host.__FARMSLOT_RPC_TELEMETRY__;
  if (!ring) {
    ring = [];
    host.__FARMSLOT_RPC_TELEMETRY__ = ring;
  }
  ring.push({
    kind,
    method,
    bytes,
    at: Date.now(),
    ...(meta?.ok !== undefined ? { ok: meta.ok } : {}),
    ...(meta?.rowCount !== undefined ? { rowCount: meta.rowCount } : {}),
  });
  if (ring.length > MAX_DEV_RPC_TELEMETRY_ENTRIES) {
    const dropped = ring.length - MAX_DEV_RPC_TELEMETRY_ENTRIES;
    ring.splice(0, dropped);
    host.__FARMSLOT_RPC_TELEMETRY_DROPPED__ =
      (host.__FARMSLOT_RPC_TELEMETRY_DROPPED__ ?? 0) + dropped;
  }
}

export function recordDevTerminalDataChunk(eventName: string, payload: unknown): void {
  if (typeof __DEV__ === 'undefined' || !__DEV__ || eventName !== 'terminal.data') return;
  if (!payload || typeof payload !== 'object') return;
  const chunk = (payload as { data?: unknown }).data;
  if (typeof chunk !== 'string' || !chunk) return;
  const host = globalThis as DevTelemetryHost;
  const next = `${host.__FARMSLOT_TERMINAL_TAIL__ ?? ''}${chunk}`;
  host.__FARMSLOT_TERMINAL_TAIL__ =
    next.length > MAX_DEV_TERMINAL_TAIL_CHARS ? next.slice(-MAX_DEV_TERMINAL_TAIL_CHARS) : next;
}

export function recordDevRpcResponseTelemetry(
  method: string,
  frame: { ok: boolean; payload?: unknown },
  bytes: number,
): void {
  if (typeof __DEV__ === 'undefined' || !__DEV__) return;
  const rowCount =
    method === Methods.RUN_LIST &&
    frame.ok &&
    frame.payload &&
    typeof frame.payload === 'object' &&
    Array.isArray((frame.payload as { runs?: unknown }).runs)
      ? (frame.payload as { runs: unknown[] }).runs.length
      : undefined;
  recordDevRpcTelemetry('res', method, bytes, {
    ok: frame.ok,
    ...(rowCount !== undefined ? { rowCount } : {}),
  });
}

export function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function rethrowAsync(error: unknown): void {
  setTimeout(() => {
    throw error instanceof Error ? error : new Error(String(error));
  }, 0);
}

export function notifySubscribers<T>(subs: Iterable<(value: T) => void>, value: T): void {
  for (const cb of subs) {
    try {
      cb(value);
    } catch (error) {
      rethrowAsync(error);
    }
  }
}

export function isAuthenticationEntry(method: string): boolean {
  return (
    method === Methods.AUTH_CONNECT ||
    method === Methods.AUTH_SESSION_EXCHANGE ||
    method === Methods.AUTH_SESSION_REFRESH
  );
}
