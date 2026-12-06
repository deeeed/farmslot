import type { NativeSessionTool } from '@farmslot/protocol';
import type { NativeToolOutputTail } from '@farmslot/protocol/client-cache';
import { nativeToolLiveTail as nativeToolLiveTailShared } from '@farmslot/protocol/native-session-models/streaming';

export {
  countUnifiedDiffLines,
  formatThinkingDuration,
  formatTurnTelemetryLabel,
  formatWorkFoldLabel,
  isExploreTool,
  isThinkingRowStreaming,
  isToolEntryInProgress,
  isToolRowLive,
  nativeActivityGroupSummary,
  nativeThinkingHeaderLabel,
  type NativeToolDiffSummary,
  projectNativeTimeline,
  resolveLiveToolKeys,
  resolveStreamingThinkingKeys,
  resolveThinkingOpen,
  resolveTurnUsageByEntryKey,
  resolveWorkFoldLabels,
  summarizeToolDiffs,
} from '@farmslot/protocol/native-session-models/streaming';

const LIVE_TOOL_TAIL_LINES = 8;

/** ANSI-stripped output tail for an unfinished tool card (live while active, stopped after turn end). */
export function nativeToolLiveTail(
  tool: NativeSessionTool | undefined,
  options?: { live?: boolean; maxLines?: number },
): NativeToolOutputTail | undefined {
  return nativeToolLiveTailShared(tool, {
    live: options?.live,
    maxLines: options?.maxLines ?? LIVE_TOOL_TAIL_LINES,
  });
}
