import { useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import {
  type ComposerPaste,
  type ComposerReplyTarget,
  pasteChipLabel,
} from '@farmslot/protocol/native-session-models/composer-extras';

import {
  BottomSheet,
  BottomSheetHeader,
  BottomSheetScrollView,
} from '../../../components/BottomSheet';
import { colors, fonts, radii, spacing } from '../../../lib/theme';
import { nativeStyles } from '../styles/native-conversation.styles';

export function NativeReplyBanner({
  reply,
  onCancel,
}: {
  reply: ComposerReplyTarget;
  onCancel: () => void;
}) {
  return (
    <View
      testID="companion-native-reply-banner"
      style={styles.reply}
      onAccessibilityEscape={onCancel}
    >
      <View style={styles.replyText}>
        <Text style={styles.replyAuthor}>Replying to {reply.label}</Text>
        <Text numberOfLines={1} style={styles.replyPreview}>
          {reply.preview}
        </Text>
      </View>
      <Pressable
        testID="companion-native-reply-cancel"
        accessibilityRole="button"
        accessibilityLabel="Cancel reply"
        hitSlop={8}
        style={styles.dismiss}
        onPress={onCancel}
      >
        <Text style={styles.dismissText}>×</Text>
      </Pressable>
    </View>
  );
}

/** Pasted texts held beside the draft; pressing one shows it in full. */
export function NativePasteChips({
  pastes,
  disabled,
  onRemove,
  onPasteInline,
}: {
  pastes: readonly ComposerPaste[];
  disabled: boolean;
  onRemove: (id: string) => void;
  onPasteInline: (id: string) => void;
}) {
  const [openId, setOpenId] = useState('');
  const open = pastes.find((paste) => paste.id === openId);
  const close = () => setOpenId('');
  // The composer renders on every key; measuring a large text once is enough.
  const labels = useMemo(() => pastes.map((paste) => pasteChipLabel(paste.text)), [pastes]);
  return (
    <>
      <View testID="companion-native-paste-chips" style={styles.chips}>
        {pastes.map((paste, index) => {
          const label = labels[index];
          return (
            <View key={paste.id} style={styles.chip}>
              <Pressable
                testID={`companion-native-paste-open-${paste.id}`}
                accessibilityRole="button"
                accessibilityLabel={`Preview ${label}`}
                hitSlop={6}
                onPress={() => setOpenId(paste.id)}
              >
                <Text style={styles.chipText}>{label}</Text>
              </Pressable>
              <Pressable
                testID={`companion-native-paste-remove-${paste.id}`}
                accessibilityRole="button"
                accessibilityLabel={`Remove ${label}`}
                disabled={disabled}
                hitSlop={8}
                style={styles.dismiss}
                onPress={() => onRemove(paste.id)}
              >
                <Text style={styles.dismissText}>×</Text>
              </Pressable>
            </View>
          );
        })}
      </View>
      {open ? (
        <BottomSheet
          visible
          presentation="modal"
          onClose={close}
          testID="companion-native-paste-preview"
          header={<BottomSheetHeader title={pasteChipLabel(open.text)} onClose={close} />}
        >
          <BottomSheetScrollView contentContainerStyle={styles.previewBody}>
            <Text selectable testID="companion-native-paste-preview-text" style={styles.preview}>
              {open.text}
            </Text>
          </BottomSheetScrollView>
          <View style={styles.previewActions}>
            <Pressable
              testID="companion-native-paste-inline"
              accessibilityRole="button"
              disabled={disabled}
              style={[nativeStyles.composerPrimaryButton, disabled && nativeStyles.disabled]}
              onPress={() => {
                close();
                onPasteInline(open.id);
              }}
            >
              <Text style={nativeStyles.composerPrimaryButtonText}>Paste inline</Text>
            </Pressable>
            <Pressable
              testID="companion-native-paste-preview-remove"
              accessibilityRole="button"
              disabled={disabled}
              style={[nativeStyles.composerSecondaryButton, disabled && nativeStyles.disabled]}
              onPress={() => {
                close();
                onRemove(open.id);
              }}
            >
              <Text style={nativeStyles.composerSecondaryButtonText}>Remove</Text>
            </Pressable>
          </View>
        </BottomSheet>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  reply: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    borderLeftWidth: 3,
    borderLeftColor: colors.accent,
    borderRadius: radii.sm,
    backgroundColor: colors.bgCard,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  replyText: { flex: 1, minWidth: 0 },
  replyAuthor: { color: colors.accent, fontSize: fonts.sizeXs, fontWeight: '700' },
  replyPreview: { color: colors.textSecondary, fontSize: fonts.sizeXs },
  dismiss: { paddingHorizontal: spacing.xs },
  dismissText: { color: colors.textMuted, fontSize: fonts.sizeMd },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    borderRadius: radii.md,
    backgroundColor: colors.bgCard,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs + 2,
  },
  chipText: { color: colors.textPrimary, fontSize: fonts.sizeXs, fontWeight: '600' },
  previewBody: { padding: spacing.md },
  preview: { color: colors.textPrimary, fontFamily: fonts.mono, fontSize: fonts.sizeXs },
  previewActions: { flexDirection: 'row', gap: spacing.sm, padding: spacing.md },
});
