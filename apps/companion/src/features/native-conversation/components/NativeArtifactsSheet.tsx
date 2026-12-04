import { memo } from 'react';
import { Modal, Pressable, ScrollView, Text, View } from 'react-native';

import type { PersistedChatArtifactSummary } from '@farmslot/protocol';

import { artifactKindLabel, type ConversationArtifactItem } from '../../../lib/native-artifacts';
import { nativeStyles as styles } from '../styles/native-conversation.styles';

export interface NativeArtifactsSheetProps {
  visible: boolean;
  items: readonly ConversationArtifactItem[];
  recentItems?: readonly PersistedChatArtifactSummary[];
  loadingRecent?: boolean;
  onClose: () => void;
  onSelect: (item: ConversationArtifactItem) => void;
  onJumpToMessage?: (item: ConversationArtifactItem) => void;
  onSelectRecent?: (item: PersistedChatArtifactSummary) => void;
}

function recentArtifactSubtitle(item: PersistedChatArtifactSummary): string {
  if (item.summary) return item.summary;
  if (item.sourceKind === 'run-report' && item.runId) {
    return item.reportPath ? `Run ${item.runId} · ${item.reportPath}` : `Run ${item.runId}`;
  }
  if (item.sourceKind === 'chat-visual' && item.sessionId) {
    return 'Previous session';
  }
  return '';
}

/**
 * Clean modal sheet listing both active-session card artifacts (`This session`) and
 * rollover-persisted gateway artifacts (`Recent visuals & HTML`).
 */
export const NativeArtifactsSheet = memo(function NativeArtifactsSheet({
  visible,
  items,
  recentItems = [],
  loadingRecent = false,
  onClose,
  onSelect,
  onJumpToMessage,
  onSelectRecent,
}: NativeArtifactsSheetProps) {
  const totalCount = items.length + recentItems.length;
  return (
    <Modal transparent visible={visible} animationType="fade" onRequestClose={onClose}>
      <View style={styles.historyShade}>
        <View testID="companion-native-artifacts-sheet" style={styles.artifactsSheet}>
          <View style={styles.artifactsSheetHeader}>
            <Text style={styles.heading}>Artifacts ({totalCount})</Text>
            <Pressable
              testID="companion-native-artifacts-close"
              accessibilityRole="button"
              style={styles.compactAction}
              onPress={onClose}
            >
              <Text style={styles.compactActionText}>Close</Text>
            </Pressable>
          </View>
          <ScrollView contentContainerStyle={styles.artifactsSheetList}>
            {items.length > 0 ? (
              <View
                testID="companion-native-artifacts-section-session"
                style={styles.artifactsSection}
              >
                <Text style={styles.artifactsSectionHeading}>This session ({items.length})</Text>
                {items.map((item) => (
                  <View key={item.id} style={styles.artifactRowWrap}>
                    <Pressable
                      testID={`companion-native-artifact-item-${item.entryKey}-${item.cardIndex}`}
                      accessibilityRole="button"
                      style={styles.artifactRow}
                      onPress={() => onSelect(item)}
                    >
                      <View style={styles.artifactRowHeader}>
                        <View style={styles.artifactKindPill}>
                          <Text style={styles.artifactKindPillText}>{item.kindLabel}</Text>
                        </View>
                        <Text numberOfLines={1} style={styles.artifactRowTitle}>
                          {item.title}
                        </Text>
                        {item.receiptLabel ? (
                          <View style={styles.artifactReceiptPill}>
                            <Text style={styles.artifactReceiptText}>{item.receiptLabel}</Text>
                          </View>
                        ) : null}
                      </View>
                      {item.summary ? (
                        <Text numberOfLines={2} style={styles.artifactRowSummary}>
                          {item.summary}
                        </Text>
                      ) : null}
                    </Pressable>
                    {item.kind === 'visual' && onJumpToMessage ? (
                      <Pressable
                        testID={`companion-native-artifact-jump-${item.entryKey}-${item.cardIndex}`}
                        accessibilityRole="button"
                        style={styles.artifactJumpButton}
                        onPress={() => onJumpToMessage(item)}
                      >
                        <Text style={styles.artifactJumpButtonText}>Jump to message</Text>
                      </Pressable>
                    ) : null}
                  </View>
                ))}
              </View>
            ) : null}
            {recentItems.length > 0 ? (
              <View
                testID="companion-native-artifacts-section-recent"
                style={styles.artifactsSection}
              >
                <Text style={styles.artifactsSectionHeading}>
                  Recent visuals &amp; HTML ({recentItems.length})
                </Text>
                {recentItems.map((item) => {
                  const subtitle = recentArtifactSubtitle(item);
                  return (
                    <Pressable
                      key={item.id}
                      testID={`companion-native-recent-artifact-item-${item.id}`}
                      accessibilityRole="button"
                      style={styles.artifactRow}
                      onPress={() => onSelectRecent?.(item)}
                    >
                      <View style={styles.artifactRowHeader}>
                        <View style={styles.artifactKindPill}>
                          <Text style={styles.artifactKindPillText}>
                            {artifactKindLabel(item.kind)}
                          </Text>
                        </View>
                        <Text numberOfLines={1} style={styles.artifactRowTitle}>
                          {item.title}
                        </Text>
                        {item.sourceKind === 'run-report' ? (
                          <View style={styles.artifactReceiptPill}>
                            <Text style={styles.artifactReceiptText}>Run report</Text>
                          </View>
                        ) : null}
                      </View>
                      {subtitle ? (
                        <Text numberOfLines={2} style={styles.artifactRowSummary}>
                          {subtitle}
                        </Text>
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>
            ) : loadingRecent ? (
              <Text style={styles.artifactRowSummary}>Loading recent visuals &amp; HTML…</Text>
            ) : null}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
});
