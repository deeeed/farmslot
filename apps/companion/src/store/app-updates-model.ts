export type AppUpdateStatus =
  | 'disabled'
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'downloaded'
  | 'restarting'
  | 'error';

export interface DownloadedUpdateSummary {
  updateId: string | null;
  message: string | null;
}

export interface UpdateRestartAttempt {
  attemptedAt: string;
  currentUpdateId?: string;
  targetUpdateId?: string;
}

export interface ShouldPollForUpdatesInput {
  nowMs: number;
  lastCheckedAtMs: number | null;
  minIntervalMs: number;
  busy: boolean;
  updatesEnabled: boolean;
  status?: AppUpdateStatus;
}

export interface ShouldShowUpdateBannerInput {
  status: AppUpdateStatus;
  downloadedUpdateId: string | null;
  dismissedBannerUpdateId: string | null;
}

export interface FormatUpdateBannerSubtitleInput {
  downloadedUpdateId: string | null;
  downloadedUpdateMessage: string | null;
  maxLength?: number;
}

export interface ShouldSkipAutoReloadInput {
  attempt: UpdateRestartAttempt | null;
  currentUpdateId?: string | null;
  targetUpdateId?: string | null;
  nowMs: number;
  retryWindowMs?: number;
}

export interface SettingsTabBadgeSpec {
  badge: string;
  tone: 'accent' | 'error';
}

export const FOREGROUND_UPDATE_POLL_MIN_INTERVAL_MS = 180_000;
export const PERIODIC_UPDATE_POLL_INTERVAL_MS = 900_000;
export const AUTO_RELOAD_RETRY_WINDOW_MS = 600_000;
export const PENDING_UPDATE_DISMISS_KEY = '__pending__';

const DEFAULT_SUBTITLE_MAX_LENGTH = 48;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.replace(/\s+/g, ' ').trim();
  return normalized.length > 0 ? normalized : null;
}

function firstOtaReleaseNoteText(rawNotes: unknown): string | null {
  if (!Array.isArray(rawNotes)) return null;
  for (const entry of rawNotes) {
    if (!isRecord(entry)) continue;
    const text = normalizeNonEmptyString(entry.text);
    if (text) return text;
  }
  return null;
}

/**
 * Safely parses a persisted OTA restart-attempt JSON payload without type escapes.
 */
export function parseUpdateRestartAttempt(raw: string | null): UpdateRestartAttempt | null {
  if (!raw) return null;
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) return null;
  if (typeof parsed.attemptedAt !== 'string') return null;
  const currentUpdateId =
    typeof parsed.currentUpdateId === 'string' ? parsed.currentUpdateId : undefined;
  const targetUpdateId =
    typeof parsed.targetUpdateId === 'string' ? parsed.targetUpdateId : undefined;
  return { attemptedAt: parsed.attemptedAt, currentUpdateId, targetUpdateId };
}

/**
 * Guards cold-launch auto-reload against reload loops: if a recent attempt within
 * `retryWindowMs` already tried the exact `targetUpdateId` and `currentUpdateId`
 * did not advance, skip auto-reload so the user can manually tap Restart instead.
 */
export function shouldSkipAutoReloadForAttempt({
  attempt,
  currentUpdateId,
  targetUpdateId,
  nowMs,
  retryWindowMs = AUTO_RELOAD_RETRY_WINDOW_MS,
}: ShouldSkipAutoReloadInput): boolean {
  if (!attempt || !Number.isFinite(nowMs)) return false;
  const normalizedTarget = normalizeNonEmptyString(targetUpdateId);
  const normalizedAttemptTarget = normalizeNonEmptyString(attempt.targetUpdateId);
  if (!normalizedTarget || !normalizedAttemptTarget) return false;
  if (normalizedTarget !== normalizedAttemptTarget) return false;

  const normalizedCurrent = normalizeNonEmptyString(currentUpdateId);
  if (normalizedCurrent === normalizedTarget) return false;

  const attemptedAtMs = Date.parse(attempt.attemptedAt);
  if (!Number.isFinite(attemptedAtMs)) return false;
  const elapsedMs = nowMs - attemptedAtMs;
  return elapsedMs >= 0 && elapsedMs < Math.max(0, retryWindowMs);
}

/**
 * Determines whether a background/foreground OTA poll should run now, throttling
 * repeated checks, skipping when an update is already downloaded, and avoiding
 * concurrent checks when an update flow is busy.
 */
export function shouldPollForUpdates({
  nowMs,
  lastCheckedAtMs,
  minIntervalMs,
  busy,
  updatesEnabled,
  status,
}: ShouldPollForUpdatesInput): boolean {
  if (!updatesEnabled || busy) return false;
  if (
    status === 'downloaded' ||
    status === 'checking' ||
    status === 'downloading' ||
    status === 'restarting' ||
    status === 'disabled'
  ) {
    return false;
  }
  if (!Number.isFinite(nowMs)) return false;
  if (lastCheckedAtMs === null || !Number.isFinite(lastCheckedAtMs)) return true;
  const elapsedMs = nowMs - lastCheckedAtMs;
  if (elapsedMs < 0) return false;
  return elapsedMs >= Math.max(0, minIntervalMs);
}

/**
 * Returns the dismissal tracking key for a pending downloaded update.
 */
export function bannerDismissKeyForUpdate(downloadedUpdateId: string | null): string {
  return normalizeNonEmptyString(downloadedUpdateId) ?? PENDING_UPDATE_DISMISS_KEY;
}

/**
 * Determines whether the global Companion OTA update banner should be visible.
 * Downloading and restarting states are always visible; a downloaded update stays
 * visible unless explicitly snoozed for that exact update ID.
 */
export function shouldShowUpdateBanner({
  status,
  downloadedUpdateId,
  dismissedBannerUpdateId,
}: ShouldShowUpdateBannerInput): boolean {
  if (status === 'downloading' || status === 'restarting') return true;
  if (status !== 'downloaded') return false;
  if (dismissedBannerUpdateId === null) return true;
  return dismissedBannerUpdateId !== bannerDismissKeyForUpdate(downloadedUpdateId);
}

/**
 * Safely extracts an update ID and optional human-readable summary label from an
 * `expo-updates` manifest without type escapes.
 */
export function extractDownloadedUpdateSummary(
  manifest: unknown,
  fallbackUpdateId?: string | null,
): DownloadedUpdateSummary {
  const manifestRecord = isRecord(manifest) ? manifest : null;
  const updateId =
    normalizeNonEmptyString(manifestRecord?.id) ?? normalizeNonEmptyString(fallbackUpdateId);

  let message: string | null = null;
  if (manifestRecord) {
    const extra = isRecord(manifestRecord.extra) ? manifestRecord.extra : null;
    const expoClient = extra && isRecord(extra.expoClient) ? extra.expoClient : null;
    const clientExtra = expoClient && isRecord(expoClient.extra) ? expoClient.extra : null;

    if (clientExtra) {
      message =
        firstOtaReleaseNoteText(clientExtra.otaReleaseNotes) ??
        normalizeNonEmptyString(clientExtra.otaMessage) ??
        normalizeNonEmptyString(clientExtra.updateMessage) ??
        normalizeNonEmptyString(clientExtra.commitMessage);
    }

    if (!message && isRecord(manifestRecord.metadata)) {
      const metadata = manifestRecord.metadata;
      message =
        normalizeNonEmptyString(metadata.message) ??
        normalizeNonEmptyString(metadata.updateMessage) ??
        normalizeNonEmptyString(metadata.releaseNotes) ??
        normalizeNonEmptyString(metadata.commitMessage) ??
        normalizeNonEmptyString(metadata.branchName);
    }
  }

  return { updateId, message };
}

/**
 * Formats a crisp single-line subtitle for the update banner or Settings CTA:
 * prefers a truncated update message, falling back to an 8-char update ID.
 */
export function formatUpdateBannerSubtitle({
  downloadedUpdateId,
  downloadedUpdateMessage,
  maxLength = DEFAULT_SUBTITLE_MAX_LENGTH,
}: FormatUpdateBannerSubtitleInput): string | null {
  const limit = Math.max(8, Math.floor(maxLength));
  const message = normalizeNonEmptyString(downloadedUpdateMessage);
  if (message) {
    if (message.length <= limit) return message;
    return `${message.slice(0, limit - 1).trimEnd()}…`;
  }
  const updateId = normalizeNonEmptyString(downloadedUpdateId);
  if (updateId) {
    return updateId.slice(0, 8);
  }
  return null;
}

/**
 * Resolves the Settings tab bar badge for Companion OTA update status.
 */
export function resolveSettingsTabBadge(status: AppUpdateStatus): SettingsTabBadgeSpec | null {
  if (status === 'downloaded') return { badge: '1', tone: 'accent' };
  if (status === 'error') return { badge: '!', tone: 'error' };
  return null;
}
