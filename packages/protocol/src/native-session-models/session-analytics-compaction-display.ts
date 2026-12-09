import { formatContextTokens } from '../client-cache/native-context-meter.js';
import type { NativeSessionCompactionEvent } from '../rpc/native-session.js';

/**
 * Format an inline timeline compaction divider label:
 * `Context compacted (auto) · 148k → 32k tokens`, falling back to `Context compacted`.
 */
export function formatCompactionDividerText(
  compaction: NativeSessionCompactionEvent | undefined,
): string {
  const triggerPart =
    compaction?.trigger === 'auto'
      ? 'Context compacted (auto)'
      : compaction?.trigger === 'manual'
        ? 'Context compacted (manual)'
        : 'Context compacted';
  const pre =
    typeof compaction?.preTokens === 'number' &&
    Number.isFinite(compaction.preTokens) &&
    compaction.preTokens >= 0
      ? compaction.preTokens
      : undefined;
  const post =
    typeof compaction?.postTokens === 'number' &&
    Number.isFinite(compaction.postTokens) &&
    compaction.postTokens >= 0
      ? compaction.postTokens
      : undefined;
  if (pre !== undefined && post !== undefined) {
    return `${triggerPart} · ${formatContextTokens(pre)} → ${formatContextTokens(post)} tokens`;
  }
  if (pre !== undefined) {
    return `${triggerPart} · from ${formatContextTokens(pre)} tokens`;
  }
  if (post !== undefined) {
    return `${triggerPart} · to ${formatContextTokens(post)} tokens`;
  }
  return triggerPart;
}
