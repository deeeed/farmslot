import type { NativeWork } from '@farmslot/protocol/client-cache';

export interface LiveActivityInput {
  streaming: boolean;
  connected: boolean;
  work?: NativeWork;
  nowMs: number;
  fallbackStartedAtMs?: number | null;
  activeStepLabel?: string | null;
}

export interface LiveActivityPillModel {
  visible: boolean;
  statusLabel: string;
  detailLabel: string | null;
  elapsedLabel: string;
  accessibilityLabel: string;
}

const MAX_INLINE_STATUS_CHARS = 44;

/**
 * Format elapsed working time with fixed-width friendly units (`14s`, `1m 08s`, `1h 03m`).
 */
export function formatLiveActivityElapsed(elapsedMs: number): string {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return '0s';
  const totalSeconds = Math.floor(elapsedMs / 1000);
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes >= 60) {
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  }
  if (totalMinutes > 0) {
    const seconds = totalSeconds % 60;
    return `${totalMinutes}m ${String(seconds).padStart(2, '0')}s`;
  }
  return `${totalSeconds}s`;
}

function truncateInlineStatus(raw: string): string {
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (normalized.length <= MAX_INLINE_STATUS_CHARS) return normalized;
  return `${normalized.slice(0, MAX_INLINE_STATUS_CHARS - 1).trimEnd()}…`;
}

/**
 * Resolve the compact 1-line live activity pill model shown above the composer while streaming.
 * Offline, the pill keeps its line and says so, so the conversation above never moves.
 */
export function resolveLiveActivityPillModel(input: LiveActivityInput): LiveActivityPillModel {
  if (!input.streaming) {
    return {
      visible: false,
      statusLabel: '',
      detailLabel: null,
      elapsedLabel: '0s',
      accessibilityLabel: '',
    };
  }

  const startedAtMs =
    input.work && Number.isFinite(input.work.since)
      ? input.work.since
      : input.fallbackStartedAtMs != null && Number.isFinite(input.fallbackStartedAtMs)
        ? input.fallbackStartedAtMs
        : input.nowMs;

  const elapsedLabel = formatLiveActivityElapsed(input.nowMs - startedAtMs);
  if (!input.connected) {
    return {
      visible: true,
      statusLabel: 'Offline',
      detailLabel: null,
      elapsedLabel,
      // The turn may have ended while offline: its activity is unknown, its time the last known.
      accessibilityLabel: `Offline. Agent activity unknown, last known elapsed ${elapsedLabel}`,
    };
  }
  const rawTool = input.work?.tool?.trim() || '';
  const rawStep = input.activeStepLabel?.trim() || '';

  const primaryRaw = rawTool || rawStep || 'Working';
  const statusLabel = truncateInlineStatus(primaryRaw);

  const detailParts: string[] = [];
  if (rawTool && rawTool !== statusLabel) {
    detailParts.push(rawTool);
  }
  if (rawStep && rawStep !== primaryRaw) {
    detailParts.push(rawStep);
  }
  const detailLabel = detailParts.length > 0 ? detailParts.join(' · ') : null;

  return {
    visible: true,
    statusLabel,
    detailLabel,
    elapsedLabel,
    accessibilityLabel: `Agent active: ${statusLabel}, elapsed ${elapsedLabel}`,
  };
}
