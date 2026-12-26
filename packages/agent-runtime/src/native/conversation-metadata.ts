import type {
  NativeCommandReceipt,
  NativeConversationPage,
  NativeConversationReset,
  NativeSessionReadResult,
} from '@farmslot/protocol';
import { isNativeReceiptActivelyQueued } from '@farmslot/protocol/native-session-models/queued-followups';

const encodedBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function stripQueuedReceiptPreview(receipt: NativeCommandReceipt): NativeCommandReceipt {
  const { text: _text, textTruncated: _textTruncated, ...compact } = receipt;
  return compact;
}

/** Keep request/receipt counts explicit when metadata needs an authorized detail read. */
export function boundedMetadata(page: NativeSessionReadResult): NativeConversationPage {
  const {
    omissions: _omissions,
    historyBefore: _historyBefore,
    truncated: _truncated,
    activePrefixAfter: _activePrefixAfter,
    coalescedThrough: _coalescedThrough,
    openingPrompt: _openingPrompt,
    analytics: _analytics,
    ...pageMetadata
  } = page as NativeConversationReset;
  const base = { ...pageMetadata, events: [], commands: [], pendingRequests: [] };
  let remaining = 96 * 1024 - encodedBytes(base);
  const take = <T>(items: T[], fallback?: (item: T) => T | undefined): T[] => {
    const kept: T[] = [];
    for (let i = items.length - 1; i >= 0; i--) {
      let candidate = items[i];
      let bytes = encodedBytes(candidate);
      if (bytes > remaining && fallback) {
        const compact = fallback(candidate);
        if (compact) {
          candidate = compact;
          bytes = encodedBytes(candidate);
        }
      }
      if (bytes > remaining) continue;
      kept.unshift(candidate);
      remaining -= bytes;
    }
    return kept;
  };
  const pendingRequests = take(pageMetadata.pendingRequests);
  const commands = take(pageMetadata.commands, (receipt) =>
    isNativeReceiptActivelyQueued(receipt) && receipt.text !== undefined
      ? stripQueuedReceiptPreview(receipt)
      : undefined,
  );
  const inherited =
    'metadataOmitted' in pageMetadata
      ? (pageMetadata as NativeConversationPage).metadataOmitted
      : undefined;
  const omitted = {
    commands: pageMetadata.commands.length - commands.length + (inherited?.commands ?? 0),
    pendingRequests:
      pageMetadata.pendingRequests.length -
      pendingRequests.length +
      (inherited?.pendingRequests ?? 0),
  };
  return {
    ...pageMetadata,
    events: [],
    commands,
    pendingRequests,
    ...(omitted.commands || omitted.pendingRequests ? { metadataOmitted: omitted } : {}),
  };
}
