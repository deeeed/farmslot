import React, { useCallback, useEffect, useState } from 'react';
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ScalePressable } from '../../components/ui/ScalePressable';
import { colors, fonts, radii, spacing } from '../../lib/theme';

export interface SettingsSheetModalProps {
  visible: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  onDismiss?: () => void;
  children: React.ReactNode;
  testID?: string;
}

export function SettingsSheetModal({
  visible,
  title,
  subtitle,
  onClose,
  onDismiss,
  children,
  testID,
}: SettingsSheetModalProps) {
  const insets = useSafeAreaInsets();
  const isIos = Platform.OS === 'ios';
  const [contentMounted, setContentMounted] = useState(visible);

  useEffect(() => {
    if (visible) {
      setContentMounted(true);
    } else if (!isIos) {
      // RN Modal's onDismiss only fires on iOS; unmount immediately on Android after close.
      setContentMounted(false);
    }
  }, [isIos, visible]);

  const handleDismiss = useCallback(() => {
    setContentMounted(false);
    onDismiss?.();
  }, [onDismiss]);

  const shouldRenderContent = visible || contentMounted;

  const sheetBody = (
    <View style={[styles.sheet, !isIos && styles.androidSheet]} testID={testID}>
      <View style={styles.handleRow}>
        <View style={styles.handle} />
      </View>

      <View style={styles.header}>
        <View style={styles.headerCopy}>
          <Text style={styles.title} numberOfLines={1}>
            {title}
          </Text>
          {subtitle ? (
            <Text style={styles.subtitle} numberOfLines={1}>
              {subtitle}
            </Text>
          ) : null}
        </View>
        <ScalePressable
          testID={testID ? `${testID}-done` : 'settings-sheet-done'}
          accessibilityRole="button"
          accessibilityLabel="Done"
          haptic="selection"
          scaleTo={0.96}
          style={styles.doneButton}
          onPress={onClose}
        >
          <Text style={styles.doneText}>Done</Text>
        </ScalePressable>
      </View>

      <KeyboardAvoidingView style={styles.flex} behavior={isIos ? undefined : 'height'}>
        <ScrollView
          testID={testID ? `${testID}-scroll` : undefined}
          collapsable={false}
          automaticallyAdjustKeyboardInsets={isIos}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          contentContainerStyle={[
            styles.scrollContent,
            { paddingBottom: Math.max(spacing.xxxl, insets.bottom + spacing.xl) },
          ]}
        >
          {children}
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle={isIos ? 'pageSheet' : undefined}
      allowSwipeDismissal={isIos}
      transparent={!isIos}
      statusBarTranslucent={!isIos}
      onRequestClose={onClose}
      onDismiss={handleDismiss}
    >
      {shouldRenderContent ? (
        isIos ? (
          sheetBody
        ) : (
          <View style={styles.androidBackdrop}>
            <Pressable
              style={styles.androidScrim}
              accessibilityRole="button"
              accessibilityLabel="Close sheet"
              onPress={onClose}
            />
            {sheetBody}
          </View>
        )
      ) : null}
    </Modal>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
  androidBackdrop: {
    backgroundColor: 'rgba(0, 0, 0, 0.65)',
    flex: 1,
    justifyContent: 'flex-end',
  },
  androidScrim: {
    flex: 1,
  },
  sheet: {
    backgroundColor: colors.bgBase,
    flex: 1,
  },
  androidSheet: {
    borderColor: colors.borderSubtle,
    borderTopLeftRadius: radii.lg + 6,
    borderTopRightRadius: radii.lg + 6,
    borderTopWidth: 1,
    flex: 0,
    height: '90%',
    overflow: 'hidden',
  },
  handleRow: {
    alignItems: 'center',
    paddingBottom: spacing.xs,
    paddingTop: spacing.md,
  },
  handle: {
    backgroundColor: colors.borderStrong,
    borderRadius: radii.pill,
    height: 4,
    width: 36,
  },
  header: {
    alignItems: 'center',
    borderBottomColor: colors.borderSubtle,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: spacing.md,
    justifyContent: 'space-between',
    paddingBottom: spacing.md,
    paddingHorizontal: spacing.xl,
    paddingTop: spacing.sm,
  },
  headerCopy: {
    flex: 1,
    gap: 2,
    minWidth: 0,
  },
  title: {
    color: colors.textPrimary,
    fontSize: fonts.sizeLg + 1,
    fontWeight: '800',
    letterSpacing: -0.2,
  },
  subtitle: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs + 1,
  },
  doneButton: {
    backgroundColor: colors.accent + '1F',
    borderColor: colors.accent + '55',
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm + 1,
  },
  doneText: {
    color: colors.accent,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
  },
  scrollContent: {
    gap: spacing.xl,
    padding: spacing.xl,
  },
});
