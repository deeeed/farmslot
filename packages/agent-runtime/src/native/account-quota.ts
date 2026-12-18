/**
 * Native per-seat quota: structured provider rate-limit payloads → shared windows,
 * plus a node-local store keyed by runner + profile directory so session events
 * (Claude `rate_limit_event`) reach the profile's account observation.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  type NativeSeatQuota,
  nativeSeatQuota,
  type ProviderUsageWindow,
  providerUsageWindow,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { durableWrite } from './storage.js';

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function windows(entries: [ProviderUsageWindow['kind'], unknown][]): ProviderUsageWindow[] {
  return entries.flatMap(([kind, value]) => {
    const window = providerUsageWindow(kind, value);
    return window ? [window] : [];
  });
}

/** Codex app-server `RateLimitSnapshot` (`account/rateLimits/read` or `/updated`). */
export function codexRateLimitWindows(snapshot: unknown): ProviderUsageWindow[] {
  const value = object(snapshot);
  return windows([
    ['primary', value?.primary],
    ['secondary', value?.secondary],
  ]);
}

const CLAUDE_WINDOW_MINUTES: Record<string, number> = { five_hour: 300, seven_day: 10_080 };

/**
 * Claude stream-json `rate_limit_event.rate_limit_info`. `unifiedWindows` carries
 * 0–1 utilization per window; the 5h window is primary and the 7d window secondary.
 */
export function claudeRateLimitWindows(info: unknown): ProviderUsageWindow[] {
  const unified = object(object(info)?.unifiedWindows);
  if (!unified) return [];
  const window = (name: string) => {
    const raw = object(unified[name]);
    if (!raw) return undefined;
    const utilization = raw.utilization;
    return {
      ...(typeof utilization === 'number' ? { usedPercent: utilization * 100 } : {}),
      resetsAt: raw.resetsAt,
      windowMinutes: CLAUDE_WINDOW_MINUTES[name],
    };
  };
  const fiveHour = window('five_hour');
  const sevenDay = window('seven_day');
  return windows(
    fiveHour
      ? [
          ['primary', fiveHour],
          ['secondary', sevenDay],
        ]
      : [['primary', sevenDay]],
  );
}

function seatQuotaPath(home: string): string {
  return join(home, 'native-seat-quota.json');
}

function seatKey(runner: string, directory: string): string {
  const absolute = resolve(directory);
  return `${runner}:${existsSync(absolute) ? realpathSync(absolute) : absolute}`;
}

function readStore(home: string): Record<string, unknown> {
  try {
    return object(JSON.parse(readFileSync(seatQuotaPath(home), 'utf8'))) ?? {};
  } catch {
    // Missing or torn store only loses the cached sample; the next event rewrites it.
    return {};
  }
}

/** Claude profile directory a native session or probe reads its login from. */
export function claudeSeatDirectory(env: NodeJS.ProcessEnv): string {
  return env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude');
}

export function recordSeatQuota(
  runner: string,
  directory: string,
  quota: NativeSeatQuota,
  home = currentFarmPaths('node').config,
): void {
  if (!quota.windows.length) return;
  const store = readStore(home);
  store[seatKey(runner, directory)] = quota;
  mkdirSync(home, { recursive: true, mode: 0o700 });
  durableWrite(seatQuotaPath(home), store);
}

/** Latest sample for a seat, without windows that have reset since it was recorded. */
export function readSeatQuota(
  runner: string,
  directory: string,
  home = currentFarmPaths('node').config,
  nowMs = Date.now(),
): NativeSeatQuota | undefined {
  const quota = nativeSeatQuota(readStore(home)[seatKey(runner, directory)]);
  if (!quota) return undefined;
  const current = quota.windows.filter(
    (window) => !window.resetsAt || Date.parse(window.resetsAt) > nowMs,
  );
  return current.length ? { ...quota, windows: current } : undefined;
}

/** Records one Claude `rate_limit_event` for the session's profile seat. Never throws. */
export function recordClaudeRateLimitEvent(
  message: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
) {
  const parsed = claudeRateLimitWindows(message.rate_limit_info);
  if (!parsed.length) return;
  try {
    recordSeatQuota('claude', claudeSeatDirectory(env), {
      windows: parsed,
      source: 'native-event',
      observedAt: new Date().toISOString(),
    });
  } catch (error) {
    // Quota telemetry is advisory: a read-only config home must not fail the session.
    console.warn(`[native-seat-quota] claude record failed: ${(error as Error).message}`);
  }
}
