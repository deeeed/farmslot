import type { FileTransferProgress } from '@farmslot/protocol';

export interface FileTransferUiEntry extends FileTransferProgress {
  updatedAt: number;
  startedAt?: number;
  surfacedInGlobal?: boolean;
}

/** Keep completed/failed rows visible so operators and recipe screenshots see the outcome. */
export const FILE_TRANSFER_RETENTION_MS = 30_000;
/** Minimum payload size to immediately surface a running transfer in the global top-bar pill. */
export const GLOBAL_TRANSFER_MIN_BYTES = 256 * 1024;
/** Minimum active duration before a small running transfer surfaces in the global top-bar pill. */
export const GLOBAL_TRANSFER_MIN_DURATION_MS = 300;
/** Short fade window for completed transfers in the global top-bar pill. */
export const GLOBAL_DONE_RETENTION_MS = 3_000;

export function upsertFileTransfer(
  entries: FileTransferUiEntry[],
  progress: FileTransferProgress,
  now = Date.now(),
): FileTransferUiEntry[] {
  const idx = entries.findIndex((e) => e.transferId === progress.transferId);
  const existing = idx >= 0 ? entries[idx] : undefined;
  const startedAt = existing ? (existing.startedAt ?? existing.updatedAt) : now;
  const surfacedInGlobal =
    existing?.surfacedInGlobal === true ||
    progress.state === 'failed' ||
    progress.state === 'cancelled' ||
    progress.totalBytes >= GLOBAL_TRANSFER_MIN_BYTES ||
    now - startedAt >= GLOBAL_TRANSFER_MIN_DURATION_MS;
  const next: FileTransferUiEntry = {
    ...progress,
    startedAt,
    updatedAt: now,
    surfacedInGlobal,
  };
  if (idx < 0) return [...entries, next];
  const copy = entries.slice();
  copy[idx] = next;
  return copy;
}

export function pruneFileTransfers(
  entries: FileTransferUiEntry[],
  now = Date.now(),
  retentionMs = FILE_TRANSFER_RETENTION_MS,
): FileTransferUiEntry[] {
  return entries.filter((e) => {
    if (e.state === 'running') return true;
    return now - e.updatedAt < retentionMs;
  });
}

export function transferPercent(
  progress: Pick<FileTransferProgress, 'bytesTransferred' | 'totalBytes'>,
): number {
  if (!progress.totalBytes || progress.totalBytes <= 0) return 0;
  return Math.min(100, Math.round((progress.bytesTransferred / progress.totalBytes) * 100));
}

export function formatTransferBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

/**
 * Strict run scoping for pipeline/run-detail: only transfers that name this run.
 * Unscoped transfers stay on the global banner only (not bound to a run canvas).
 */
export function filterTransfersForRun(
  entries: readonly FileTransferUiEntry[],
  runId: string | undefined | null,
): FileTransferUiEntry[] {
  if (!runId) return [...entries];
  return entries.filter((e) => e.runId === runId);
}

/** Clear successful rows globally or for one run; active and diagnostic rows remain visible. */
export function clearCompletedFileTransferEntries(
  entries: readonly FileTransferUiEntry[],
  runId?: string | null,
): FileTransferUiEntry[] {
  return entries.filter(
    (entry) => entry.state !== 'done' || (runId ? entry.runId !== runId : false),
  );
}

/**
 * Bind a transfer to a pipeline special node so one run-scoped session cannot
 * animate both package-refresh and finalize at once.
 * - package-refresh: mirror phase
 * - finalize: upload phase
 */
export function transferForPipelineNode(
  entry: FileTransferUiEntry | null | undefined,
  node: 'package-refresh' | 'finalize',
): FileTransferUiEntry | null {
  if (!entry) return null;
  return entry.phase === (node === 'package-refresh' ? 'mirror' : 'upload') ? entry : null;
}

export function formatPipelineTransferMeta(entry: FileTransferUiEntry): string {
  const pct =
    entry.totalBytes > 0
      ? Math.min(100, Math.round((entry.bytesTransferred / entry.totalBytes) * 100))
      : 0;
  const files =
    entry.filesTotal != null && entry.filesTotal > 0
      ? ` ${entry.filesCompleted ?? 0}/${entry.filesTotal}f`
      : '';
  if (entry.state === 'running') {
    const label = entry.label ? entry.label.slice(0, 14) : entry.phase;
    return `${label} ${pct}%${files}`;
  }
  if (entry.state === 'failed' || entry.state === 'cancelled') {
    return entry.state;
  }
  return entry.state === 'done' ? `done ${pct}%` : entry.state;
}

/**
 * Directory mirrors publish an aggregate entry with file/byte progress.
 * Rendering each child duplicates that progress and floods operator surfaces,
 * except failed/cancelled child rows which carry diagnostic errors.
 */
export function filterVisibleTransferEntries(
  entries: readonly FileTransferUiEntry[],
): FileTransferUiEntry[] {
  return entries.filter(
    (entry) => !entry.parentTransferId || entry.state === 'failed' || entry.state === 'cancelled',
  );
}

/**
 * Determine whether a transfer should surface in the global top-bar pill.
 * Suppresses fleeting tiny background writes while immediately surfacing failures,
 * large transfers (>= 256 KiB), or sustained transfers (>= 300ms).
 */
export function isGlobalTransferVisible(entry: FileTransferUiEntry, now = Date.now()): boolean {
  if (entry.state === 'failed' || entry.state === 'cancelled') {
    return now - entry.updatedAt < FILE_TRANSFER_RETENTION_MS;
  }
  const startedAt = entry.startedAt ?? entry.updatedAt;
  const metActiveThreshold =
    entry.surfacedInGlobal === true ||
    entry.totalBytes >= GLOBAL_TRANSFER_MIN_BYTES ||
    (entry.state === 'running'
      ? now - startedAt >= GLOBAL_TRANSFER_MIN_DURATION_MS
      : entry.updatedAt - startedAt >= GLOBAL_TRANSFER_MIN_DURATION_MS);
  if (entry.state === 'running') {
    return metActiveThreshold;
  }
  return metActiveThreshold && now - entry.updatedAt < GLOBAL_DONE_RETENTION_MS;
}

export function filterGlobalFileTransfers(
  entries: readonly FileTransferUiEntry[],
  now = Date.now(),
): FileTransferUiEntry[] {
  return filterVisibleTransferEntries(entries).filter((entry) =>
    isGlobalTransferVisible(entry, now),
  );
}

/**
 * Milliseconds until the next global-pill visibility transition (either a small
 * running transfer crossing the duration threshold or a completed/failed row expiring).
 */
export function nextGlobalTransferVisibilityChangeMs(
  entries: readonly FileTransferUiEntry[],
  now = Date.now(),
): number | null {
  let soonest: number | null = null;
  const consider = (delayMs: number) => {
    const clamped = Math.max(0, delayMs);
    soonest = soonest === null ? clamped : Math.min(soonest, clamped);
  };

  for (const entry of entries) {
    if (entry.parentTransferId && entry.state !== 'failed' && entry.state !== 'cancelled') {
      continue;
    }
    if (entry.state === 'running') {
      if (!isGlobalTransferVisible(entry, now)) {
        const startedAt = entry.startedAt ?? entry.updatedAt;
        consider(startedAt + GLOBAL_TRANSFER_MIN_DURATION_MS - now);
      }
      continue;
    }
    if (!isGlobalTransferVisible(entry, now)) continue;
    const retention =
      entry.state === 'failed' || entry.state === 'cancelled'
        ? FILE_TRANSFER_RETENTION_MS
        : GLOBAL_DONE_RETENTION_MS;
    consider(entry.updatedAt + retention - now);
  }

  return soonest;
}

export interface GlobalFileTransferSummary {
  tone: 'running' | 'failed' | 'cancelled' | 'done';
  label: string;
  runningCount: number;
  failedCount: number;
  cancelledCount: number;
  doneCount: number;
}

export function summarizeGlobalFileTransfers(
  entries: readonly FileTransferUiEntry[],
): GlobalFileTransferSummary | null {
  if (entries.length === 0) return null;
  const running = entries.filter((e) => e.state === 'running');
  const failed = entries.filter((e) => e.state === 'failed');
  const cancelled = entries.filter((e) => e.state === 'cancelled');
  const done = entries.filter((e) => e.state === 'done');

  if (running.length > 0) {
    if (failed.length > 0) {
      const primary = running[0]!;
      const label =
        running.length === 1
          ? `Syncing ${transferPercent(primary)}% · ${failed.length} failed`
          : `${running.length} syncing · ${failed.length} failed`;
      return {
        tone: 'failed',
        label,
        runningCount: running.length,
        failedCount: failed.length,
        cancelledCount: cancelled.length,
        doneCount: done.length,
      };
    }
    const primary = running[0]!;
    const label =
      running.length === 1
        ? primary.totalBytes > 0
          ? `Syncing ${transferPercent(primary)}%`
          : 'Syncing'
        : `${running.length} syncing`;
    return {
      tone: 'running',
      label,
      runningCount: running.length,
      failedCount: 0,
      cancelledCount: cancelled.length,
      doneCount: done.length,
    };
  }

  if (failed.length > 0) {
    const label = failed.length === 1 ? 'Sync failed' : `${failed.length} sync failed`;
    return {
      tone: 'failed',
      label,
      runningCount: 0,
      failedCount: failed.length,
      cancelledCount: cancelled.length,
      doneCount: done.length,
    };
  }

  if (cancelled.length > 0) {
    const label = cancelled.length === 1 ? 'Sync cancelled' : `${cancelled.length} cancelled`;
    return {
      tone: 'cancelled',
      label,
      runningCount: 0,
      failedCount: 0,
      cancelledCount: cancelled.length,
      doneCount: done.length,
    };
  }

  return {
    tone: 'done',
    label: done.length === 1 ? 'Synced' : `${done.length} synced`,
    runningCount: 0,
    failedCount: 0,
    cancelledCount: 0,
    doneCount: done.length,
  };
}
