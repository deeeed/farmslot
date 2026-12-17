import { memo } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import {
  type ConversationArtifactItem,
  splitConversationArtifacts,
} from '../../../lib/native-artifacts';
import { colors, fonts, spacing } from '../../../lib/theme';
import { nativeStyles as styles } from '../styles/native-conversation.styles';

interface NativeArtifactsSheetProps {
  visible: boolean;
  items: readonly ConversationArtifactItem[];
  onClose: () => void;
  /** Jump to the card in the transcript (closes the sheet). */
  onSelect: (item: ConversationArtifactItem) => void;
  /** Dismiss an open decision card in place, keeping the sheet open. */
  onDismiss: (item: ConversationArtifactItem) => void;
}

function ArtifactRowHeader({ item }: { item: ConversationArtifactItem }) {
  return (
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
  );
}

/** Modal sheet listing the conversation's cards: open decisions first, then past cards. */
export const NativeArtifactsSheet = memo(function NativeArtifactsSheet({
  visible,
  items,
  onClose,
  onSelect,
  onDismiss,
}: NativeArtifactsSheetProps) {
  const { open, past } = splitConversationArtifacts(items);
  return (
    <Modal transparent visible={visible} animationType="fade" onRequestClose={onClose}>
      <View style={styles.historyShade}>
        <View testID="companion-native-artifacts-sheet" style={styles.artifactsSheet}>
          <View style={styles.artifactsSheetHeader}>
            <Text style={styles.heading}>Cards ({items.length})</Text>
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
            <Text testID="companion-native-artifacts-open-title" style={sheetStyles.sectionTitle}>
              Open ({open.length})
            </Text>
            {open.length === 0 ? (
              <Text style={sheetStyles.sectionTitle}>No decisions waiting.</Text>
            ) : null}
            {open.map((item) => {
              const testID = `companion-native-artifact-item-${item.entryKey}-${item.cardIndex}`;
              return (
                <View key={item.id} testID={testID} style={styles.artifactRow}>
                  <ArtifactRowHeader item={item} />
                  {item.summary ? (
                    <Text numberOfLines={2} style={styles.artifactRowSummary}>
                      {item.summary}
                    </Text>
                  ) : null}
                  <View style={sheetStyles.actions}>
                    <Pressable
                      testID={`${testID}-handle`}
                      accessibilityRole="button"
                      style={styles.compactAction}
                      onPress={() => onSelect(item)}
                    >
                      <Text style={styles.compactActionText}>Handle</Text>
                    </Pressable>
                    <Pressable
                      testID={`${testID}-dismiss`}
                      accessibilityRole="button"
                      style={styles.compactAction}
                      onPress={() => onDismiss(item)}
                    >
                      <Text style={styles.compactActionText}>Dismiss</Text>
                    </Pressable>
                  </View>
                </View>
              );
            })}
            {past.length ? (
              <Text testID="companion-native-artifacts-past-title" style={sheetStyles.sectionTitle}>
                Past ({past.length})
              </Text>
            ) : null}
            {past.map((item) => {
              const detail = item.receiptSummary ?? item.summary;
              return (
                <Pressable
                  key={item.id}
                  testID={`companion-native-artifact-item-${item.entryKey}-${item.cardIndex}`}
                  accessibilityRole="button"
                  style={styles.artifactRow}
                  onPress={() => onSelect(item)}
                >
                  <ArtifactRowHeader item={item} />
                  {detail ? (
                    <Text numberOfLines={2} style={styles.artifactRowSummary}>
                      {detail}
                    </Text>
                  ) : null}
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
});

const sheetStyles = StyleSheet.create({
  sectionTitle: { color: colors.textSecondary, fontSize: fonts.sizeXs, fontWeight: '700' },
  actions: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.xs },
});
