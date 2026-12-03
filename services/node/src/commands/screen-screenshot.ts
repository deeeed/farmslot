import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import WebSocket from 'ws';

import { NODE_LINK_LIMITS } from '@farmslot/protocol';

import { resolveAdbBinary } from './adb-path.js';
import { resolveLoginEnvironment } from './exec.js';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Keep inline base64 screenshots comfortably below `NODE_LINK_LIMITS.frameBytes` (1 MiB)
 * so node-link frames never get dropped for exceeding the frame budget.
 * 650 KiB binary -> ~867 KiB base64 (+ tiny JSON wrapper < 1 MiB).
 */
export const DEFAULT_MAX_INLINE_IMAGE_BYTES = 650 * 1024;
const MAX_SAFE_BASE64_BYTES = NODE_LINK_LIMITS.frameBytes - 64 * 1024;

export interface ScreenshotResult {
  data: string;
  mimeType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
  timestamp: number;
}

export interface ScreenshotRunOptions {
  timeout: number;
  maxBuffer?: number;
  env?: NodeJS.ProcessEnv;
}

export interface ScreenshotDeps {
  runCommand: (file: string, args: string[], options: ScreenshotRunOptions) => Promise<Buffer>;
  fetchJson: (url: string, timeoutMs: number) => Promise<unknown>;
  captureCdpScreenshot: (
    wsUrl: string,
    format: 'png' | 'jpeg',
    quality: number | undefined,
    timeoutMs: number,
  ) => Promise<Buffer>;
  resolveAdb: () => Promise<string>;
  platform: NodeJS.Platform;
}

/**
 * Run a capture tool without blocking the node's event loop. These calls used
 * `execSync`: an iOS screenshot of a simulator that is not booted hangs until
 * its 10 s timeout, and every 15 s thumbnail poll froze the whole node for that
 * long. Every other request it was serving (a support-bundle cleanup `rm -f`,
 * the simulator inventory) then hit its own 10 s timeout.
 */
function defaultRunCommand(
  file: string,
  args: string[],
  options: ScreenshotRunOptions,
): Promise<Buffer> {
  return new Promise((resolveRun, reject) => {
    execFile(
      file,
      args,
      { ...options, encoding: 'buffer', maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr.toString().trim();
          reject(
            new Error(
              `${file} ${args[0] ?? ''} failed: ${error.message}${detail ? `: ${detail}` : ''}`,
            ),
          );
          return;
        }
        resolveRun(stdout);
      },
    );
  });
}

async function defaultFetchJson(url: string, timeoutMs: number): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    throw new Error(`CDP HTTP ${response.status} from ${url}`);
  }
  return response.json();
}

function defaultCaptureCdpScreenshot(
  wsUrl: string,
  format: 'png' | 'jpeg',
  quality: number | undefined,
  timeoutMs: number,
): Promise<Buffer> {
  return new Promise((resolveShot, rejectShot) => {
    const socket = new WebSocket(wsUrl);
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // ignore close race
      }
      fn();
    };
    const timer = setTimeout(() => {
      finish(() => rejectShot(new Error('CDP Page.captureScreenshot timed out')));
    }, timeoutMs);

    socket.on('error', (err) => {
      finish(() => rejectShot(new Error(`CDP WebSocket error: ${err.message}`)));
    });
    socket.on('close', () => {
      finish(() => rejectShot(new Error('CDP WebSocket closed before screenshot completed')));
    });
    socket.on('open', () => {
      const params: Record<string, unknown> = { format };
      if (format === 'jpeg' && typeof quality === 'number') {
        params.quality = quality;
      }
      socket.send(JSON.stringify({ id: 1, method: 'Page.captureScreenshot', params }));
    });
    socket.on('message', (raw) => {
      try {
        const parsed = JSON.parse(raw.toString()) as {
          id?: number;
          result?: { data?: string };
          error?: { message?: string };
        };
        if (parsed.id !== 1) return;
        if (parsed.error?.message) {
          finish(() => rejectShot(new Error(`CDP screenshot error: ${parsed.error!.message}`)));
          return;
        }
        const b64 = parsed.result?.data;
        if (!b64) {
          finish(() => rejectShot(new Error('CDP screenshot returned empty data')));
          return;
        }
        finish(() => resolveShot(Buffer.from(b64, 'base64')));
      } catch (err) {
        finish(() =>
          rejectShot(
            new Error(`Invalid CDP response: ${err instanceof Error ? err.message : String(err)}`),
          ),
        );
      }
    });
  });
}

async function defaultResolveAdb(): Promise<string> {
  const loginEnv = await resolveLoginEnvironment();
  return resolveAdbBinary({
    env: { ...process.env, ...loginEnv },
    homeDir: loginEnv.HOME || undefined,
  });
}

const DEFAULT_DEPS: ScreenshotDeps = {
  runCommand: defaultRunCommand,
  fetchJson: defaultFetchJson,
  captureCdpScreenshot: defaultCaptureCdpScreenshot,
  resolveAdb: defaultResolveAdb,
  platform: process.platform,
};

export function isPngBuffer(buf: Buffer): boolean {
  return buf.length >= 24 && buf.subarray(0, 8).equals(PNG_MAGIC);
}

/**
 * Parse intrinsic image dimensions from PNG IHDR or JPEG SOF headers without
 * spawning external binaries.
 */
export function parseImageDimensions(
  buf: Buffer,
): { mimeType: 'image/png' | 'image/jpeg'; width: number; height: number } | null {
  if (isPngBuffer(buf) && buf.toString('ascii', 12, 16) === 'IHDR') {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width > 0 && height > 0) {
      return { mimeType: 'image/png', width, height };
    }
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 <= buf.length) {
      if (buf[offset] !== 0xff) break;
      while (offset < buf.length && buf[offset] === 0xff) offset += 1;
      if (offset >= buf.length) break;
      const marker = buf[offset]!;
      offset += 1;
      // Standalone markers (RST0..RST7, SOI, EOI, TEM)
      if (
        marker === 0xd8 ||
        marker === 0xd9 ||
        marker === 0x01 ||
        (marker >= 0xd0 && marker <= 0xd7)
      ) {
        continue;
      }
      if (offset + 2 > buf.length) break;
      const segmentLength = buf.readUInt16BE(offset);
      if (segmentLength < 2 || offset + segmentLength > buf.length) break;
      const isSof =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof && segmentLength >= 7) {
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        if (width > 0 && height > 0) {
          return { mimeType: 'image/jpeg', width, height };
        }
      }
      offset += segmentLength;
    }
  }
  return null;
}

function nonEmptyString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function positivePort(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535) {
    return value;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (parsed >= 1 && parsed <= 65535) return parsed;
  }
  return null;
}

export function isLoopbackUrl(rawUrl: string, allowedProtocols: readonly string[]): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      allowedProtocols.includes(parsed.protocol) &&
      LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

export function resolveLoopbackCdpEndpoint(params: Record<string, unknown>): {
  listUrl?: string;
  wsUrl?: string;
} | null {
  const debugUrl = nonEmptyString(params.browserDebugUrl);
  if (debugUrl) {
    if (isLoopbackUrl(debugUrl, ['ws:', 'wss:'])) {
      return { wsUrl: debugUrl };
    }
    if (isLoopbackUrl(debugUrl, ['http:', 'https:'])) {
      const parsed = new URL(debugUrl);
      if (parsed.pathname === '/' || parsed.pathname === '') {
        parsed.pathname = '/json';
      }
      return { listUrl: parsed.toString() };
    }
    throw new Error('browserDebugUrl must target a loopback host (127.0.0.1 or localhost)');
  }
  const port = positivePort(params.cdpPort) ?? positivePort(params.debugPort);
  if (port !== null) {
    return { listUrl: `http://127.0.0.1:${port}/json` };
  }
  return null;
}

export function resolveAndroidSerialParam(params: Record<string, unknown>): string {
  const direct =
    nonEmptyString(params.androidSerial) ||
    nonEmptyString(params.deviceSerial) ||
    nonEmptyString(params.adbDevice);
  if (direct) return direct;
  const adbPort = positivePort(params.adbPort);
  if (adbPort !== null) return `emulator-${adbPort}`;
  return '';
}

export function resolveIosSimulatorParam(params: Record<string, unknown>): string {
  return (
    nonEmptyString(params.simulatorUdid) ||
    nonEmptyString(params.iosSimulator) ||
    nonEmptyString(params.slotId)
  );
}

/** Whether `xcrun simctl` lists this simulator, by name or UDID, as booted. */
async function simulatorBooted(simulator: string, deps: ScreenshotDeps): Promise<boolean> {
  const listed = JSON.parse(
    (
      await deps.runCommand('xcrun', ['simctl', 'list', 'devices', 'booted', '-j'], {
        timeout: 10_000,
      })
    ).toString(),
  ) as { devices?: Record<string, Array<{ name?: string; udid?: string; state?: string }>> };
  return Object.values(listed.devices ?? {}).some((devices) =>
    devices.some(
      (device) =>
        device.state === 'Booted' && (device.name === simulator || device.udid === simulator),
    ),
  );
}

async function resizeOrCompressDarwin(
  buf: Buffer,
  maxWidth: number,
  maxBytes: number,
  deps: ScreenshotDeps,
): Promise<{ buf: Buffer; mimeType: 'image/png' | 'image/jpeg' }> {
  let current = buf;
  let mimeType: 'image/png' | 'image/jpeg' = parseImageDimensions(buf)?.mimeType ?? 'image/png';
  const id = `${Date.now()}-${randomUUID()}`;
  const pngTmp = resolve(tmpdir(), `farmslot-shot-${id}.png`);
  const jpgTmp = resolve(tmpdir(), `farmslot-shot-${id}.jpg`);

  try {
    if (maxWidth > 0) {
      await writeFile(pngTmp, current);
      await deps.runCommand('sips', ['-Z', String(maxWidth), pngTmp, '--out', pngTmp], {
        timeout: 5_000,
      });
      current = await readFile(pngTmp);
    }

    if (maxBytes > 0 && current.length > maxBytes) {
      await writeFile(pngTmp, current);
      await deps.runCommand(
        'sips',
        ['-s', 'format', 'jpeg', '-s', 'formatOptions', '82', pngTmp, '--out', jpgTmp],
        { timeout: 5_000 },
      );
      current = await readFile(jpgTmp);
      mimeType = 'image/jpeg';

      if (current.length > maxBytes) {
        const tighterWidth = maxWidth > 0 ? Math.min(maxWidth, 960) : 960;
        await deps.runCommand(
          'sips',
          [
            '-Z',
            String(tighterWidth),
            '-s',
            'format',
            'jpeg',
            '-s',
            'formatOptions',
            '70',
            pngTmp,
            '--out',
            jpgTmp,
          ],
          { timeout: 5_000 },
        );
        current = await readFile(jpgTmp);
        mimeType = 'image/jpeg';
      }
    }
  } finally {
    await rm(pngTmp, { force: true });
    await rm(jpgTmp, { force: true });
  }

  return { buf: current, mimeType };
}

export async function screenshotForSlot(
  params: Record<string, unknown>,
  depsOverride?: Partial<ScreenshotDeps>,
): Promise<ScreenshotResult> {
  const deps: ScreenshotDeps = { ...DEFAULT_DEPS, ...depsOverride };
  const platform = nonEmptyString(params.platform) || 'ios';
  const maxWidth =
    typeof params.maxWidth === 'number' && Number.isFinite(params.maxWidth) && params.maxWidth >= 0
      ? Math.round(params.maxWidth)
      : 180;
  const maxBytes =
    typeof params.maxBytes === 'number' && Number.isFinite(params.maxBytes) && params.maxBytes >= 0
      ? Math.round(params.maxBytes)
      : 0;

  let imageBuf: Buffer;
  let mimeType: 'image/png' | 'image/jpeg' = 'image/png';

  if (platform === 'android') {
    const serial = resolveAndroidSerialParam(params);
    if (!serial) throw new Error('No Android device serial configured for screenshot');
    const adbBin = await deps.resolveAdb();
    imageBuf = await deps.runCommand(adbBin, ['-s', serial, 'exec-out', 'screencap', '-p'], {
      timeout: 10_000,
    });
    if (!isPngBuffer(imageBuf)) {
      const snippet = imageBuf.toString('utf8', 0, 160).trim();
      throw new Error(
        snippet
          ? `Android screencap on ${serial} did not return a PNG: ${snippet}`
          : `Android device ${serial} returned empty screenshot data`,
      );
    }
  } else if (platform === 'chrome-extension' || platform === 'web' || platform === 'cdp') {
    const endpoint = resolveLoopbackCdpEndpoint(params);
    if (!endpoint) throw new Error('No CDP port or browser debug URL configured for screenshot');

    let wsUrl = endpoint.wsUrl;
    if (!wsUrl && endpoint.listUrl) {
      const rawTabs = await deps.fetchJson(endpoint.listUrl, 3_000);
      const tabs = Array.isArray(rawTabs)
        ? (rawTabs as Array<{ type?: string; webSocketDebuggerUrl?: string }>)
        : [];
      const pageTab =
        tabs.find(
          (t) =>
            t.type === 'page' &&
            typeof t.webSocketDebuggerUrl === 'string' &&
            isLoopbackUrl(t.webSocketDebuggerUrl, ['ws:', 'wss:']),
        ) ??
        tabs.find(
          (t) =>
            typeof t.webSocketDebuggerUrl === 'string' &&
            isLoopbackUrl(t.webSocketDebuggerUrl, ['ws:', 'wss:']),
        );
      wsUrl = pageTab?.webSocketDebuggerUrl;
    }
    if (!wsUrl || !isLoopbackUrl(wsUrl, ['ws:', 'wss:'])) {
      throw new Error('No active loopback CDP browser page target found');
    }

    imageBuf = await deps.captureCdpScreenshot(wsUrl, 'png', undefined, 8_000);
    if (imageBuf.length === 0) throw new Error('CDP screenshot returned empty data');
    if (maxBytes > 0 && imageBuf.length > maxBytes) {
      imageBuf = await deps.captureCdpScreenshot(wsUrl, 'jpeg', 82, 8_000);
      mimeType = 'image/jpeg';
      if (imageBuf.length > maxBytes) {
        imageBuf = await deps.captureCdpScreenshot(wsUrl, 'jpeg', 65, 8_000);
      }
    }
  } else if (platform === 'ios') {
    const simName = resolveIosSimulatorParam(params);
    if (!simName) throw new Error('No iOS simulator configured for screenshot');
    // `simctl io` on a simulator that is not booted hangs instead of failing.
    if (!(await simulatorBooted(simName, deps))) {
      throw new Error(`iOS simulator ${simName} is not booted`);
    }
    const tmp = resolve(tmpdir(), `farmslot-thumb-sim-${Date.now()}-${randomUUID()}.png`);
    try {
      await deps.runCommand('xcrun', ['simctl', 'io', simName, 'screenshot', '--type=png', tmp], {
        timeout: 10_000,
      });
      imageBuf = await readFile(tmp);
    } finally {
      await rm(tmp, { force: true });
    }
    if (imageBuf.length === 0) {
      throw new Error(`iOS simulator ${simName} returned empty screenshot data`);
    }
  } else {
    throw new Error(`Unsupported screenshot platform: ${platform}`);
  }

  // Resize or compress on macOS when requested or when exceeding the inline frame budget.
  if (
    deps.platform === 'darwin' &&
    (maxWidth > 0 || (maxBytes > 0 && imageBuf.length > maxBytes))
  ) {
    const processed = await resizeOrCompressDarwin(imageBuf, maxWidth, maxBytes, deps);
    imageBuf = processed.buf;
    mimeType = processed.mimeType;
  }

  const base64 = imageBuf.toString('base64');
  if (maxBytes > 0 && Buffer.byteLength(base64) > MAX_SAFE_BASE64_BYTES) {
    throw new Error(
      `Captured screenshot (${Math.round(imageBuf.length / 1024)} KiB) exceeds the node transport frame budget`,
    );
  }

  const dimensions = parseImageDimensions(imageBuf);

  return {
    data: base64,
    mimeType: dimensions?.mimeType ?? mimeType,
    width: dimensions?.width ?? maxWidth,
    height: dimensions?.height ?? 0,
    timestamp: Date.now(),
  };
}
