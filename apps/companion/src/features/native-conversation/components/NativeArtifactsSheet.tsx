import { memo } from 'react';
import { Modal, Pressable, ScrollView, Text, View } from 'react-native';

import type { ConversationArtifactItem } from '../../../lib/native-artifacts';
import { nativeStyles as styles } from '../styles/native-conversation.styles';

interface NativeArtifactsSheetProps {
  visible: boolean;
  items: readonly ConversationArtifactItem[];
  onClose: () => void;
  onSelect: (item: ConversationArtifactItem) => void;
}

/** Clean modal sheet listing all interactive card artifacts emitted in the active conversation. */
export const NativeArtifactsSheet = memo(function NativeArtifactsSheet({
  visible,
  items,
  onClose,
  onSelect,
}: NativeArtifactsSheetProps) {
  return (
    <Modal transparent visible={visible} animationType="fade" onRequestClose={onClose}>
      <View style={styles.historyShade}>
        <View testID="companion-native-artifacts-sheet" style={styles.artifactsSheet}>
          <View style={styles.artifactsSheetHeader}>
            <Text style={styles.heading}>Artifacts ({items.length})</Text>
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
            {items.map((item) => (
              <Pressable
                key={item.id}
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
            ))}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
});
