import { Pressable, Text, View } from 'react-native';

import type { NativeChatAttachmentRef } from '@farmslot/protocol';
import {
  type NativeOutboxItem,
  summarizeNativeQueuedFollowUp,
} from '@farmslot/protocol/native-session-models/queued-followups';

import { NativeMessageAttachments } from './NativeMessageAttachments';
import { queuedStripStyles as styles } from './NativeQueuedFollowUpsStrip.styles';

interface OutboxRowProps {
  attachmentPreviewUris?: Readonly<Record<string, string>>;
  disabled: boolean;
  onRetry?: (commandId: string) => void;
  onDismiss?: (commandId: string) => void;
}

export function NativeOutboxRows({
  items,
  attachments,
  ...row
}: OutboxRowProps & {
  items: readonly NativeOutboxItem[];
  attachments?: Readonly<Record<string, readonly NativeChatAttachmentRef[]>>;
}) {
  return items.map((item) => (
    <OutboxRow
      key={item.commandId}
      item={item}
      attachments={attachments?.[item.commandId]}
      {...row}
    />
  ));
}

/** Retry and Dismiss work on this message alone: the ones after it are already on their way. */
function OutboxRow({
  item,
  attachments,
  attachmentPreviewUris,
  disabled,
  onRetry,
  onDismiss,
}: OutboxRowProps & {
  item: NativeOutboxItem;
  attachments?: readonly NativeChatAttachmentRef[];
}) {
  return (
    <View testID="companion-native-outbox-item" style={styles.card}>
      <View style={styles.headerRow}>
        <View style={styles.previewRow}>
          <Text numberOfLines={1} style={styles.preview}>
            {summarizeNativeQueuedFollowUp(item)}
          </Text>
        </View>
        {item.state === 'unconfirmed' ? (
          <View style={styles.actionsRow}>
            <Pressable
              testID="companion-native-outbox-retry"
              accessibilityRole="button"
              accessibilityLabel="Retry"
              accessibilityHint="Sends this message again. The host never runs it twice"
              accessibilityState={{ disabled }}
              disabled={disabled}
              style={[styles.steerButton, disabled && styles.disabled]}
              onPress={() => onRetry?.(item.commandId)}
            >
              <Text style={styles.steerButtonText}>Retry</Text>
            </Pressable>
            <Pressable
              testID="companion-native-outbox-dismiss"
              accessibilityRole="button"
              accessibilityLabel="Dismiss"
              accessibilityHint="Removes this message here. The host keeps it if it arrived"
              style={styles.cancelButton}
              onPress={() => onDismiss?.(item.commandId)}
            >
              <Text style={styles.cancelButtonText}>Dismiss</Text>
            </Pressable>
          </View>
        ) : null}
      </View>
      <Text testID="companion-native-outbox-status" style={styles.metaText}>
        {item.error ? `${item.deliveryLabel}: ${item.error}` : item.deliveryLabel}
      </Text>
      <NativeMessageAttachments attachments={attachments} previewUris={attachmentPreviewUris} />
    </View>
  );
}
