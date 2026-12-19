// screen-rpc.ts — gateway → node screen RPCs: screen.subscribe (idempotent per consumer),
// screen.unsubscribe, screen.requestIdr and screen.thumbnail. Params are validated here.

import { isScreenStreamTier } from '@farmslot/protocol';

import {
  requestCaptureIdr,
  type ScreenCaptureConfig,
  screenshotForSlot,
  startCapture,
  stopCapture,
  type StreamTransport,
} from './screen.js';

function requireString(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== 'string') throw new Error(`Missing required string param: ${key}`);
  return value;
}

function optional<T>(key: string, value: T | undefined): Record<string, T> {
  return value === undefined ? {} : { [key]: value };
}

const str = (value: unknown) => (typeof value === 'string' ? value : undefined);
const num = (value: unknown) => (typeof value === 'number' ? value : undefined);

function parseV2Fields(params: Record<string, unknown>): Partial<ScreenCaptureConfig> {
  const { protocolVersion, tier, consumerId } = params;
  if (protocolVersion !== undefined && protocolVersion !== 1 && protocolVersion !== 2) {
    throw new Error(`Unsupported screen protocolVersion: ${String(protocolVersion)}`);
  }
  if (tier !== undefined && !isScreenStreamTier(tier)) {
    throw new Error(`Invalid screen stream tier: ${String(tier)}`);
  }
  if (consumerId !== undefined && (typeof consumerId !== 'string' || !consumerId)) {
    throw new Error('consumerId must be a non-empty string');
  }
  return {
    ...(protocolVersion === 2 ? { protocolVersion } : {}),
    ...(tier !== undefined ? { tier } : {}),
    ...(consumerId !== undefined ? { consumerId } : {}),
  };
}

export function parseScreenCaptureConfig(params: Record<string, unknown>): ScreenCaptureConfig {
  return {
    slotId: requireString(params, 'slotId'),
    platform: requireString(params, 'platform'),
    ...optional('resourceId', str(params.resourceId)),
    ...optional('frameKey', str(params.frameKey) || undefined),
    ...optional('maxFps', num(params.maxFps)),
    ...optional('maxSize', num(params.maxSize)),
    ...optional('windowAppName', str(params.windowAppName)),
    ...optional('iosWindowName', str(params.iosWindowName)),
    ...optional('androidSerial', str(params.androidSerial)),
    ...optional('browserPid', num(params.browserPid)),
    ...optional('cdpPort', num(params.cdpPort)),
    ...optional('repo', str(params.repo)),
    ...optional('runtimeDir', str(params.runtimeDir)),
    ...parseV2Fields(params),
  };
}

export async function handleScreenRpc(
  method: string,
  params: Record<string, unknown>,
  transport: StreamTransport,
): Promise<unknown> {
  if (method === 'screen.subscribe') {
    return startCapture(parseScreenCaptureConfig(params), transport);
  }
  if (method === 'screen.unsubscribe') {
    stopCapture(parseScreenCaptureConfig(params));
    return { ok: true };
  }
  if (method === 'screen.requestIdr') {
    const captureGen = num(params.captureGen);
    return requestCaptureIdr({
      slotId: requireString(params, 'slotId'),
      platform: requireString(params, 'platform'),
      ...optional('resourceId', str(params.resourceId)),
      ...optional('frameKey', str(params.frameKey)),
      ...optional('captureGen', captureGen),
    });
  }
  if (method === 'screen.thumbnail') return screenshotForSlot(params);
  throw new Error(`Unknown screen method: ${method}`);
}
