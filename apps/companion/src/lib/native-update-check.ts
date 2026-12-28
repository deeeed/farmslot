import { compareSemver } from '@farmslot/protocol/format';

export const NATIVE_RELEASE_TAGS_URL =
  'https://api.github.com/repos/deeeed/farmslot/git/matching-refs/tags/companion-v';
export const NATIVE_UPDATE_CACHE_KEY = '@farmslot:nativeUpdateCheck';
export const NATIVE_UPDATE_DISMISSED_KEY = '@farmslot:nativeUpdateDismissedVersion';
export const NATIVE_UPDATE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const NATIVE_UPDATE_TIMEOUT_MS = 5_000;

const PLAY_STORE_URL = 'https://play.google.com/store/apps/details?id=net.siteed.farmslot';
const APP_STORE_URL = 'https://apps.apple.com/app/id6774911412';

// Exactly X.Y.Z: prereleases, build metadata and leading zeros are not store releases.
const RELEASE_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const RELEASE_TAG_PREFIX = 'refs/tags/companion-v';

export interface NativeUpdateStorage {
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
}

export interface NativeUpdateCheckOptions {
  storage: NativeUpdateStorage;
  /** Skip the cache, for a check the user asked for. */
  force?: boolean;
  url?: string;
  timeoutMs?: number;
  now?: () => number;
}

export interface NativeUpdateCheckResult {
  latestVersion: string | null;
  /** False when the check failed and `latestVersion` is only what an older check saw. */
  confirmed: boolean;
}

interface CachedCheck {
  version: string;
  checkedAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function nativeStoreUrl(platform: string): string {
  return platform === 'ios' ? APP_STORE_URL : PLAY_STORE_URL;
}

/** Highest `companion-vX.Y.Z` in GitHub's matching-refs response, or null when it has none. */
export function latestReleaseVersion(payload: unknown): string | null {
  if (!Array.isArray(payload)) return null;
  let latest: string | null = null;
  for (const entry of payload) {
    if (!isRecord(entry) || typeof entry.ref !== 'string') continue;
    if (!entry.ref.startsWith(RELEASE_TAG_PREFIX)) continue;
    const version = entry.ref.slice(RELEASE_TAG_PREFIX.length);
    if (!RELEASE_VERSION.test(version)) continue;
    if (latest === null || compareSemver(version, latest) > 0) latest = version;
  }
  return latest;
}

/** The latest version when it is strictly newer than the installed one, otherwise null. */
export function availableNativeUpdate(
  installedVersion: string | null | undefined,
  latestVersion: string | null,
): string | null {
  if (!installedVersion || !RELEASE_VERSION.test(installedVersion) || !latestVersion) return null;
  return compareSemver(latestVersion, installedVersion) > 0 ? latestVersion : null;
}

function parseCachedCheck(raw: string | null): CachedCheck | null {
  if (!raw) return null;
  const value: unknown = JSON.parse(raw);
  if (!isRecord(value)) return null;
  const { version, checkedAt } = value;
  if (typeof version !== 'string' || !RELEASE_VERSION.test(version)) return null;
  if (typeof checkedAt !== 'number' || !Number.isFinite(checkedAt)) return null;
  return { version, checkedAt };
}

async function readCachedCheck(storage: NativeUpdateStorage): Promise<CachedCheck | null> {
  try {
    return parseCachedCheck(await storage.getItem(NATIVE_UPDATE_CACHE_KEY));
  } catch {
    // An unreadable cache only costs one more request, which then replaces it.
    return null;
  }
}

async function fetchLatestVersion(url: string, timeoutMs: number): Promise<string | null> {
  const controller = new AbortController();
  // The timer also covers reading the body, so it is cleared only once that is parsed.
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: { Accept: 'application/vnd.github+json' },
      signal: controller.signal,
    });
    return response.ok ? latestReleaseVersion(await response.json()) : null;
  } catch {
    // Offline, timed out or not JSON: expected on a phone, and the next check tries again.
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Reads the latest release, from the cache for 6 hours. Never throws: a failed check is quiet. */
export async function checkLatestNativeVersion({
  storage,
  force = false,
  url = NATIVE_RELEASE_TAGS_URL,
  timeoutMs = NATIVE_UPDATE_TIMEOUT_MS,
  now = Date.now,
}: NativeUpdateCheckOptions): Promise<NativeUpdateCheckResult> {
  const cached = await readCachedCheck(storage);
  if (cached && !force) {
    const age = now() - cached.checkedAt;
    // A negative age means the clock moved back; trusting it could hold the cache for years.
    if (age >= 0 && age < NATIVE_UPDATE_CACHE_TTL_MS) {
      return { latestVersion: cached.version, confirmed: true };
    }
  }

  const version = await fetchLatestVersion(url, timeoutMs);
  if (version === null) return { latestVersion: cached?.version ?? null, confirmed: false };

  try {
    const entry: CachedCheck = { version, checkedAt: now() };
    await storage.setItem(NATIVE_UPDATE_CACHE_KEY, JSON.stringify(entry));
  } catch {
    // The answer is still good without the cache; the next launch just asks again.
    return { latestVersion: version, confirmed: true };
  }
  return { latestVersion: version, confirmed: true };
}
