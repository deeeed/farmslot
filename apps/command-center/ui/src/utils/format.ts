import { formatBytes as formatBytesShared } from '@farmslot/protocol/format';

export function formatBytes(bytes: number): string {
  return formatBytesShared(bytes, { maxUnit: 'MB' });
}
