import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { QuickActionsModal as Modal } from '../features/quick-actions/QuickActionsModal';
import { formatShortUpdateId, type WhatsNewDisplayPayload } from '../lib/release-notes';
import { colors, fonts, radii, spacing } from '../lib/theme';

import { screenDim } from './screen-dim';

interface WhatsNewModalProps {
  visible: boolean;
  notes: WhatsNewDisplayPayload;
  onDismiss: () => void;
}

export function WhatsNewModal({ visible, notes, onDismiss }: WhatsNewModalProps) {
  const sections =
    notes.sections && notes.sections.length > 0
      ? notes.sections.filter((section) => section.items.length > 0)
      : [];
  const hasContent = sections.length > 0 || notes.items.length > 0;
  if (!hasContent) return null;

  const dateSuffix = notes.date ? ` · ${notes.date}` : '';
  const shortUpdateId = formatShortUpdateId(notes.updateId);

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onDismiss}>
      <View style={styles.backdrop} testID="whats-new-modal">
        <View style={styles.panel}>
          <View style={styles.kickerRow}>
            <Text style={styles.kicker} testID="whats-new-kicker">
              {notes.kicker}
            </Text>
            {shortUpdateId ? (
              <View style={styles.updateBadge} testID="whats-new-update-badge">
                <Text style={styles.updateBadgeText}>{shortUpdateId}</Text>
              </View>
            ) : null}
          </View>
          <Text style={styles.title}>
            Companion v{notes.version}
            {dateSuffix}
          </Text>
          <ScrollView style={styles.listScroll} contentContainerStyle={styles.listContent}>
            {sections.length > 0
              ? sections.map((section) => (
                  <View key={section.title} style={styles.sectionBlock}>
                    <Text style={styles.sectionTitle}>{section.title}</Text>
                    {section.items.map((item, index) => (
                      <View key={`${section.title}-${index}-${item}`} style={styles.itemRow}>
                        <Text style={styles.bullet}>•</Text>
                        <Text style={styles.itemText}>{item}</Text>
                      </View>
                    ))}
                  </View>
                ))
              : notes.items.map((item, index) => (
                  <View key={`${index}-${item}`} style={styles.itemRow}>
                    <Text style={styles.bullet}>•</Text>
                    <Text style={styles.itemText}>{item}</Text>
                  </View>
                ))}
          </ScrollView>
          <Pressable style={styles.button} onPress={onDismiss} testID="whats-new-dismiss">
            <Text style={styles.buttonText}>Got it</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    ...screenDim,
    backgroundColor: 'rgba(0,0,0,0.55)',
    justifyContent: 'center',
    padding: spacing.xl,
  },
  panel: {
    backgroundColor: colors.bgCard,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    padding: spacing.xl,
    maxHeight: '70%',
  },
  kickerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  kicker: {
    color: colors.textMuted,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
    textTransform: 'uppercase',
    letterSpacing: 1,
    flexShrink: 1,
  },
  updateBadge: {
    backgroundColor: colors.bgCardHover,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
  },
  updateBadgeText: {
    color: colors.textSecondary,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
  },
  title: {
    color: colors.textPrimary,
    fontSize: fonts.sizeLg,
    fontWeight: '600',
    marginTop: spacing.sm,
    marginBottom: spacing.lg,
  },
  listScroll: {
    marginBottom: spacing.lg,
  },
  listContent: {
    gap: spacing.md,
  },
  sectionBlock: {
    gap: spacing.md,
  },
  sectionTitle: {
    color: colors.textMuted,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
    textTransform: 'uppercase',
    letterSpacing: 0.8,
  },
  itemRow: {
    flexDirection: 'row',
    gap: spacing.md,
  },
  bullet: {
    color: colors.accent,
    fontSize: fonts.sizeMd,
    lineHeight: 20,
  },
  itemText: {
    flex: 1,
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    lineHeight: 20,
  },
  button: {
    alignSelf: 'flex-end',
    backgroundColor: colors.accent,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  buttonText: {
    color: colors.bgBase,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeSm,
    fontWeight: '600',
  },
});
