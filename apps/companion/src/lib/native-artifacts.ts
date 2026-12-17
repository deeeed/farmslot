import type { NativeCommandReceipt } from '@farmslot/protocol';
import type { NativeTimelineEntry } from '@farmslot/protocol/client-cache';
import {
  applyQueuedCardReplies,
  type CardReceiptLookup,
  type ConversationArtifactItem,
  extractConversationArtifacts,
} from '@farmslot/protocol/native-session-models/artifacts';

export {
  applyQueuedCardReplies,
  artifactKindLabel,
  type CardReceiptLookup,
  type ConversationArtifactCard,
  type ConversationArtifactCounts,
  type ConversationArtifactItem,
  countConversationArtifactDecisions,
  extractConversationArtifacts,
  inferredCardReceipts,
  queuedCardReplyReceipts,
  splitConversationArtifacts,
  summarizeArtifactCard,
} from '@farmslot/protocol/native-session-models/artifacts';

type QueuedReplyCommand = Pick<
  NativeCommandReceipt,
  'commandId' | 'queued' | 'submitted' | 'state' | 'text'
>;

interface CachedArtifactProjection {
  sessionScope: string;
  cardReceipts: CardReceiptLookup | undefined;
  extracted: ConversationArtifactItem[];
  commands: readonly QueuedReplyCommand[] | undefined;
  effective: readonly ConversationArtifactItem[];
}

const EMPTY_ARTIFACTS: readonly ConversationArtifactItem[] = [];
const projectionByEntries = new WeakMap<readonly NativeTimelineEntry[], CachedArtifactProjection>();

/**
 * Single shared effective card projection for Companion's header counts, Cards sheet, and
 * transcript receipts. Extracts once per transcript/local-receipt change and reapplies the
 * queued-reply overlay only when host commands change, mirroring Command Center.
 */
export function getEffectiveConversationArtifacts(
  entries: readonly NativeTimelineEntry[],
  options: {
    sessionScope: string;
    cardReceipts?: CardReceiptLookup;
    commands: readonly QueuedReplyCommand[];
  },
): readonly ConversationArtifactItem[] {
  if (!entries.length) return EMPTY_ARTIFACTS;
  const cached = projectionByEntries.get(entries);
  const extracted =
    cached &&
    cached.sessionScope === options.sessionScope &&
    cached.cardReceipts === options.cardReceipts
      ? cached.extracted
      : extractConversationArtifacts(entries, {
          sessionScope: options.sessionScope,
          cardReceipts: options.cardReceipts,
        });
  if (cached?.extracted === extracted && cached.commands === options.commands) {
    return cached.effective;
  }
  const effective = applyQueuedCardReplies(extracted, options.commands);
  projectionByEntries.set(entries, {
    sessionScope: options.sessionScope,
    cardReceipts: options.cardReceipts,
    extracted,
    commands: options.commands,
    effective,
  });
  return effective;
}
