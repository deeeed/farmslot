/**
 * Native per-seat quota: structured provider rate-limit payloads → shared windows,
 * plus one node-local file per runner + profile directory so session events
 * (Claude `rate_limit_event`) reach the profile's account observation.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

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
 * 0–1 utilization per window; single-window events may carry `rateLimitType` + `utilization`.
 * The 5h window is primary and the 7d window secondary.
 */
export function claudeRateLimitWindows(info: unknown): ProviderUsageWindow[] {
  const infoObj = object(info);
  const unified = object(infoObj?.unifiedWindows);
  if (unified) {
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
  const rateLimitType = infoObj?.rateLimitType;
  const utilization = infoObj?.utilization;
  if (
    typeof rateLimitType === 'string' &&
    Object.hasOwn(CLAUDE_WINDOW_MINUTES, rateLimitType) &&
    typeof utilization === 'number'
  ) {
    return windows([
      [
        'primary',
        {
          usedPercent: utilization * 100,
          resetsAt: infoObj?.resetsAt,
          windowMinutes: CLAUDE_WINDOW_MINUTES[rateLimitType],
        },
      ],
    ]);
  }
  return [];
}

/**
 * Claude stream-json `get_usage` control response (`rate_limits_available`, `rate_limits`).
 * Unlike `rate_limit_event`, `get_usage` reports `utilization` directly on a 0–100 scale
 * and `resets_at` as an ISO-8601 timestamp.
 */
export function claudeGetUsageWindows(payload: unknown): ProviderUsageWindow[] {
  const response = object(payload);
  if (response?.rate_limits_available !== true) return [];
  const rateLimits = object(response.rate_limits);
  if (!rateLimits) return [];
  const window = (name: string) => {
    const raw = object(rateLimits[name]);
    if (!raw) return undefined;
    const utilization =
      typeof raw.utilization_precise === 'number' ? raw.utilization_precise : raw.utilization;
    if (typeof utilization !== 'number') return undefined;
    return {
      usedPercent: utilization,
      resetsAt: raw.resets_at,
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

const ANTIGRAVITY_WINDOWS: Record<string, [ProviderUsageWindow['kind'], number]> = {
  '5h': ['primary', 300],
  weekly: ['secondary', 10_080],
};

/**
 * `agy usage --json` → one 5h (primary) and one weekly (secondary) window per model group
 * (Gemini Models, Claude and GPT models). `remaining_fraction` is 0–1; a full bucket omits
 * its reset. Unknown windows and a non-SUCCESS status yield no windows.
 */
export function antigravityUsageWindows(output: unknown): ProviderUsageWindow[] {
  const value = object(output);
  const groups = object(object(value?.command)?.data)?.groups;
  if (value?.status !== 'SUCCESS' || !Array.isArray(groups)) return [];
  return windows(
    groups.flatMap((entry) => {
      const group = object(entry);
      const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
      return buckets.flatMap((raw): [ProviderUsageWindow['kind'], unknown][] => {
        const bucket = object(raw);
        const name = bucket?.window;
        const spec =
          typeof name === 'string' && Object.hasOwn(ANTIGRAVITY_WINDOWS, name)
            ? ANTIGRAVITY_WINDOWS[name]
            : undefined;
        if (!spec) return [];
        const fraction = bucket?.remaining_fraction;
        return [
          [
            spec[0],
            {
              ...(typeof fraction === 'number' ? { remainingPercent: fraction * 100 } : {}),
              resetsAt: bucket?.reset_time,
              windowMinutes: spec[1],
              group: group?.name,
            },
          ],
        ];
      });
    }),
  );
}

/** One file per seat, so concurrent sessions of different seats never overwrite each other. */
function seatQuotaPath(runner: string, directory: string, home: string): string {
  const absolute = resolve(directory);
  const seat = `${runner}:${existsSync(absolute) ? realpathSync(absolute) : absolute}`;
  const key = createHash('sha256').update(seat).digest('hex').slice(0, 32);
  return join(home, 'native-seat-quota', `${key}.json`);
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
  const file = seatQuotaPath(runner, directory, home);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  durableWrite(file, quota);
}

/** Latest sample for a seat, without windows that have reset since it was recorded. */
export function readSeatQuota(
  runner: string,
  directory: string,
  home = currentFarmPaths('node').config,
  nowMs = Date.now(),
): NativeSeatQuota | undefined {
  let quota: NativeSeatQuota | undefined;
  try {
    quota = nativeSeatQuota(
      JSON.parse(readFileSync(seatQuotaPath(runner, directory, home), 'utf8')),
    );
  } catch (error) {
    // No sample yet is normal. An unreadable one only loses cached quota: the next event rewrites it.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      console.warn(`[native-seat-quota] ${runner} read failed: ${(error as Error).message}`);
    return undefined;
  }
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
): NativeSeatQuota | undefined {
  const parsed = claudeRateLimitWindows(message.rate_limit_info);
  if (!parsed.length) return undefined;
  const quota: NativeSeatQuota = {
    windows: parsed,
    source: 'native-event',
    observedAt: new Date().toISOString(),
  };
  try {
    recordSeatQuota('claude', claudeSeatDirectory(env), quota);
  } catch (error) {
    // Quota telemetry is advisory: a read-only config home must not fail the session.
    console.warn(`[native-seat-quota] claude record failed: ${(error as Error).message}`);
  }
  return quota;
}
