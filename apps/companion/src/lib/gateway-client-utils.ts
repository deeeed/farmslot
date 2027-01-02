import { gatewayAuthenticationRefused, hasAuthErrorCode, Methods } from '@farmslot/protocol';
import type { ResourceConnectionReason } from '@farmslot/protocol/client-cache';
import { utf8ByteLength } from '@farmslot/protocol/performance';

export interface DevRpcTelemetryEntry {
  seq?: number;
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
  __FARMSLOT_RPC_TELEMETRY_SEQ__?: number;
  __FARMSLOT_TERMINAL_TAIL__?: string;
  __FARMSLOT_TERMINAL_CHARS__?: number;
}

if (typeof __DEV__ !== 'undefined' && __DEV__) {
  const host = globalThis as DevTelemetryHost;
  if (!Array.isArray(host.__FARMSLOT_RPC_TELEMETRY__)) {
    host.__FARMSLOT_RPC_TELEMETRY__ = [];
  }
  if (typeof host.__FARMSLOT_RPC_TELEMETRY_SEQ__ !== 'number') {
    host.__FARMSLOT_RPC_TELEMETRY_SEQ__ = 0;
  }
  if (typeof host.__FARMSLOT_TERMINAL_TAIL__ !== 'string') {
    host.__FARMSLOT_TERMINAL_TAIL__ = '';
  }
  if (typeof host.__FARMSLOT_TERMINAL_CHARS__ !== 'number') {
    host.__FARMSLOT_TERMINAL_CHARS__ = 0;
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
  const seq = (host.__FARMSLOT_RPC_TELEMETRY_SEQ__ ?? 0) + 1;
  host.__FARMSLOT_RPC_TELEMETRY_SEQ__ = seq;
  ring.push({
    seq,
    kind,
    method,
    bytes,
    at: Date.now(),
    ...(meta?.ok !== undefined ? { ok: meta.ok } : {}),
    ...(meta?.rowCount !== undefined ? { rowCount: meta.rowCount } : {}),
  });
  if (ring.length > MAX_DEV_RPC_TELEMETRY_ENTRIES) {
    ring.splice(0, ring.length - MAX_DEV_RPC_TELEMETRY_ENTRIES);
  }
}

export function recordDevTerminalDataChunk(eventName: string, payload: unknown): void {
  if (typeof __DEV__ === 'undefined' || !__DEV__ || eventName !== 'terminal.data') return;
  if (!payload || typeof payload !== 'object') return;
  const chunk = (payload as { data?: unknown }).data;
  if (typeof chunk !== 'string' || !chunk) return;
  const host = globalThis as DevTelemetryHost;
  host.__FARMSLOT_TERMINAL_CHARS__ = (host.__FARMSLOT_TERMINAL_CHARS__ ?? 0) + chunk.length;
  const next = `${host.__FARMSLOT_TERMINAL_TAIL__ ?? ''}${chunk}`;
  host.__FARMSLOT_TERMINAL_TAIL__ =
    next.length > MAX_DEV_TERMINAL_TAIL_CHARS ? next.slice(-MAX_DEV_TERMINAL_TAIL_CHARS) : next;
}

export function recordDevEventTelemetry(
  eventName: string,
  payload: unknown,
  rawData: string,
): void {
  if (typeof __DEV__ === 'undefined' || !__DEV__) return;
  recordDevRpcTelemetry('event', eventName, utf8ByteLength(rawData));
  recordDevTerminalDataChunk(eventName, payload);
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

export function classifyAuthFailure(error: Error): {
  authRequired: boolean;
  reason: ResourceConnectionReason;
  message: string;
} {
  const authRequired = gatewayAuthenticationRefused(error);
  const reason: ResourceConnectionReason = hasAuthErrorCode(error, 'AUTH_SESSION_ENDED')
    ? 'session-ended'
    : authRequired
      ? 'credential-refused'
      : 'network';
  return { authRequired, reason, message: `Authentication failed: ${error.message}` };
}
