// Metro CDP target discovery, WebSocket JSON-RPC client, and best-effort `/symbolicate`.
import { execSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { createGzip } from 'node:zlib';

import WebSocket from 'ws';

import type { TraceEvent } from '@farmslot/recipe-runner/runtime/cdp-trace';

import type { JsHotspotEntry } from './cdp-profile-summary.js';

export interface MetroCdpTarget {
  id: string;
  title?: string;
  description?: string;
  appId?: string;
  deviceName?: string;
  type?: string;
  webSocketDebuggerUrl?: string;
}

export interface CdpRpcSocket {
  call(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  on(method: string, handler: (params: Record<string, unknown>) => void): () => void;
  close(): void;
}

function detectEn0Ip(): string | null {
  try {
    const ip = execSync('ipconfig getifaddr en0 2>/dev/null', { encoding: 'utf8' }).trim();
    return ip || null;
  } catch {
    return null;
  }
}

function detectLanHost(): string | null {
  if (process.env.REACT_NATIVE_PACKAGER_HOSTNAME?.trim()) {
    return process.env.REACT_NATIVE_PACKAGER_HOSTNAME.trim();
  }
  try {
    const iface = execSync("route get default 2>/dev/null | awk '/interface:/{print $2; exit}'", {
      encoding: 'utf8',
    }).trim();
    if (iface) {
      const ip = execSync(`ipconfig getifaddr ${iface} 2>/dev/null`, { encoding: 'utf8' }).trim();
      if (ip) return ip;
    }
    return detectEn0Ip();
  } catch {
    return detectEn0Ip();
  }
}

export function resolveMetroOrigins(metroPort: string, explicitOrigin?: string): string[] {
  if (explicitOrigin?.trim()) return [explicitOrigin.trim().replace(/\/$/, '')];
  const candidates = [`http://127.0.0.1:${metroPort}`, `http://localhost:${metroPort}`];
  const lan = detectLanHost();
  if (lan) candidates.push(`http://${lan}:${metroPort}`);
  return [...new Set(candidates)];
}

function selectCdpTarget(
  targets: MetroCdpTarget[],
  targetId?: string,
  appIdHint?: string,
): MetroCdpTarget {
  const debuggable = targets.filter((t) => Boolean(t.webSocketDebuggerUrl));
  if (targetId) {
    const exact = debuggable.find((t) => t.id === targetId);
    if (!exact) throw new Error(`CDP target id "${targetId}" was not found on Metro.`);
    return exact;
  }
  if (appIdHint) {
    const matches = debuggable.filter((t) => t.appId === appIdHint);
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) {
      const ids = matches
        .map((t) => `${t.id} (${t.deviceName ?? t.title ?? 'unknown'})`)
        .join(', ');
      throw new Error(
        `Ambiguous Metro CDP targets for appId "${appIdHint}" (${matches.length} devices): ${ids}. Set CDP_TARGET_ID to select one device.`,
      );
    }
    throw new Error(
      `No Metro CDP target matched configured appId "${appIdHint}" (found: ${debuggable.map((t) => t.appId ?? t.title ?? t.id).join(', ') || 'none'}).`,
    );
  }
  const hermes = debuggable.filter(
    (t) =>
      t.appId?.includes('farmslot') ||
      t.title?.includes('Hermes') ||
      t.description?.includes('React Native'),
  );
  if (hermes.length === 1) return hermes[0]!;
  if (hermes.length > 1) {
    const ids = hermes.map((t) => `${t.id} (${t.appId ?? t.title ?? 'unknown'})`).join(', ');
    throw new Error(
      `Ambiguous Metro CDP targets (${hermes.length} runtimes): ${ids}. Set FARMSLOT_RECIPE_APP_ID or CDP_TARGET_ID.`,
    );
  }
  if (debuggable.length === 1) return debuggable[0]!;
  throw new Error(
    debuggable.length > 1
      ? `Multiple Metro CDP targets found (${debuggable.length}); set FARMSLOT_RECIPE_APP_ID or CDP_TARGET_ID.`
      : 'No React Native CDP target found on Metro.',
  );
}

export async function discoverMetroCdpTarget(
  metroPort: string,
  opts: { origin?: string; targetId?: string; appIdHint?: string } = {},
): Promise<{ target: MetroCdpTarget; origin: string }> {
  const origins = resolveMetroOrigins(metroPort, opts.origin);
  let lastError: unknown;
  for (const origin of origins) {
    try {
      const res = await fetch(`${origin}/json/list`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const targets = (await res.json()) as MetroCdpTarget[];
      const target = selectCdpTarget(targets, opts.targetId, opts.appIdHint);
      return { target, origin };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export interface GzipTraceWriter {
  writeEvent(event: TraceEvent): boolean;
  finish(): Promise<void>;
  destroy(): void;
  readonly error: Error | undefined;
  overflow: boolean;
  eventCount: number;
}

export function createBoundedGzipTraceWriter(
  filePath: string,
  maxBytes: number,
  maxEvents: number,
): GzipTraceWriter {
  const gzip = createGzip({ level: 6 });
  const fileStream = createWriteStream(filePath);
  let bytesWritten = 0;
  let eventCount = 0;
  let overflow = false;
  let first = true;
  let streamError: Error | undefined;
  let finished = false;
  let rejectPendingFinish: ((error: Error) => void) | undefined;

  const failStreams = (err: unknown) => {
    const error = err instanceof Error ? err : new Error(String(err));
    if (!streamError) streamError = error;
    gzip.unpipe(fileStream);
    if (!gzip.destroyed) gzip.destroy();
    if (!fileStream.destroyed) fileStream.destroy();
    rejectPendingFinish?.(streamError);
    rejectPendingFinish = undefined;
  };

  fileStream.on('error', failStreams);
  gzip.on('error', failStreams);
  fileStream.once('finish', () => {
    finished = true;
  });

  gzip.pipe(fileStream);
  gzip.write('{"traceEvents":[');

  return {
    get overflow() {
      return overflow;
    },
    get eventCount() {
      return eventCount;
    },
    get error() {
      return streamError;
    },
    writeEvent(event) {
      if (overflow || streamError) return false;
      const serialized = JSON.stringify(event);
      const nextBytes = bytesWritten + Buffer.byteLength(serialized) + 1;
      if (eventCount >= maxEvents || nextBytes > maxBytes) {
        overflow = true;
        return false;
      }
      gzip.write(first ? serialized : `,${serialized}`);
      first = false;
      bytesWritten = nextBytes;
      eventCount += 1;
      return true;
    },
    async finish() {
      if (streamError) throw streamError;
      if (finished) return;
      await new Promise<void>((resolve, reject) => {
        if (streamError) return reject(streamError);
        if (finished) return resolve();
        rejectPendingFinish = reject;
        fileStream.once('finish', () => {
          rejectPendingFinish = undefined;
          resolve();
        });
        fileStream.once('close', () => {
          if (streamError) {
            rejectPendingFinish = undefined;
            reject(streamError);
          }
        });
        gzip.end(']}\n');
      });
    },
    destroy() {
      gzip.unpipe(fileStream);
      if (!gzip.destroyed) gzip.destroy();
      if (!fileStream.destroyed) fileStream.destroy();
    },
  };
}

export async function openCdpSocket(wsUrl: string, origin: string): Promise<CdpRpcSocket> {
  const ws = new WebSocket(wsUrl, {
    headers: { Origin: origin },
    handshakeTimeout: 15_000,
    maxPayload: 64 * 1024 * 1024,
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', (err) => reject(err));
  });
  let nextId = 0;
  const pending = new Map<
    number,
    { resolve(v: unknown): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }
  >();
  const listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();

  const failAll = (error: Error) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };
  ws.on('error', (err) => failAll(err instanceof Error ? err : new Error(String(err))));
  ws.on('close', (code, reason) =>
    failAll(new Error(`Metro CDP closed (${code}): ${String(reason)}`)),
  );
  ws.on('message', (raw) => {
    let msg: {
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
      result?: unknown;
      error?: { message?: string };
    };
    try {
      msg = JSON.parse(String(raw)) as typeof msg;
    } catch {
      return undefined;
    }
    if (typeof msg.id === 'number') {
      const entry = pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
      else entry.resolve(msg.result);
      return;
    }
    if (msg.method) {
      const set = listeners.get(msg.method);
      if (set) {
        const params = msg.params ?? {};
        for (const fn of set) fn(params);
      }
    }
  });

  return {
    call(method, params = {}, timeoutMs = 20_000) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Metro CDP ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    on(method, handler) {
      let set = listeners.get(method);
      if (!set) {
        set = new Set();
        listeners.set(method, set);
      }
      set.add(handler);
      return () => {
        set?.delete(handler);
      };
    },
    close() {
      failAll(new Error('CDP socket closed by client'));
      ws.close();
    },
  };
}

/** Best-effort Metro `/symbolicate` mapping for top hotspots so reports show TS source locations. */
export async function symbolicateHotspotsWithMetro(
  metroPort: string,
  hotspots: JsHotspotEntry[],
  origin?: string,
): Promise<JsHotspotEntry[]> {
  const candidates = hotspots.filter((h) => h.url.startsWith('http') && h.lineNumber >= 0);
  if (candidates.length === 0) return hotspots;
  const baseOrigin = resolveMetroOrigins(metroPort, origin)[0];
  try {
    const stack = candidates.map((h) => ({
      file: h.url,
      methodName: h.functionName,
      lineNumber: h.lineNumber + 1,
      column: h.columnNumber,
    }));
    const res = await fetch(`${baseOrigin}/symbolicate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return hotspots;
    const data = (await res.json()) as {
      stack?: Array<{
        file?: string | null;
        methodName?: string | null;
        lineNumber?: number | null;
        column?: number | null;
      }>;
    };
    if (!Array.isArray(data.stack) || data.stack.length !== candidates.length) return hotspots;
    const mapped = new Map<JsHotspotEntry, JsHotspotEntry>();
    candidates.forEach((orig, i) => {
      const sym = data.stack![i];
      if (!sym?.file) return;
      mapped.set(orig, {
        ...orig,
        functionName:
          sym.methodName && sym.methodName !== '<unknown>' ? sym.methodName : orig.functionName,
        url: sym.file,
        lineNumber: typeof sym.lineNumber === 'number' ? sym.lineNumber : orig.lineNumber,
        columnNumber: typeof sym.column === 'number' ? sym.column : orig.columnNumber,
      });
    });
    return hotspots.map((h) => mapped.get(h) ?? h);
  } catch {
    // Symbolication is best-effort; raw bundle frames remain intact if Metro is unreachable.
    return hotspots;
  }
}
