import {
  formatBytes as formatBytesShared,
  formatDuration as formatDurationShared,
  formatPreciseDuration,
} from '@farmslot/protocol/format';

export { formatPreciseDuration };

export function relativeTime(dateStr: string | null | undefined): string {
  if (!dateStr) return '';
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

export function formatDuration(ms: number | undefined): string {
  return formatDurationShared(ms, { style: 'minutes', emptyFallback: '-' });
}

export function shortId(value: string | null | undefined): string {
  if (!value) return '-';
  return value.length > 10 ? `${value.slice(0, 8)}…` : value;
}

export function formatDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

export function formatBytes(bytes: number): string {
  return formatBytesShared(bytes, { maxUnit: 'MB', invalidFallback: '-' });
}
