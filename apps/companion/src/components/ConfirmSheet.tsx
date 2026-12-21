import React, { useEffect, useRef, useSyncExternalStore } from 'react';
import {
  AccessibilityInfo,
  type HostInstance,
  Keyboard,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { type ActiveConfirm, type ConfirmButton, confirmController } from '../lib/confirm';
import { colors, fonts, radii, spacing } from '../lib/theme';

import { BottomSheet, BottomSheetScrollView } from './BottomSheet';

/** Actions first, in the order given; the cancel button sits last, nearest the thumb. */
function orderedButtons(buttons: readonly ConfirmButton[]) {
  const indexed = buttons.map((button, index) => ({ button, index }));
  return [
    ...indexed.filter(({ button }) => button.style !== 'cancel'),
    ...indexed.filter(({ button }) => button.style === 'cancel'),
  ];
}

function ConfirmSheetView({ confirm }: { confirm: ActiveConfirm }) {
  const { id } = confirm;
  // Drawn first mid-close (its outlet changed while it slid out): there is nothing left to animate.
  const mountedClosing = useRef(confirm.closing).current;
  const titleRef = useRef<HostInstance>(null);
  useEffect(() => {
    if (mountedClosing) {
      confirmController.finish(id);
      return;
    }
    // A raised keyboard would cover the buttons; a screen reader starts on the question.
    Keyboard.dismiss();
    if (titleRef.current) AccessibilityInfo.sendAccessibilityEvent(titleRef.current, 'focus');
  }, [id, mountedClosing]);

  return (
    <BottomSheet
      presentation="overlay"
      visible={!confirm.closing}
      dismissible={confirm.dismissible}
      showGrabber={confirm.dismissible}
      onClose={() => confirmController.cancel(id)}
      onDismiss={() => confirmController.finish(id)}
      containerTestID="confirm-sheet"
      testID="confirm-sheet-surface"
      backdropTestID="confirm-sheet-backdrop"
      backdropAccessibilityLabel="Dismiss"
      accessibilityLabel={confirm.title}
    >
      <View style={styles.body}>
        {/* A long message scrolls; the buttons below it always stay on screen. */}
        <BottomSheetScrollView style={styles.copy} contentContainerStyle={styles.copyContent}>
          <Text ref={titleRef} style={styles.title} accessibilityRole="header">
            {confirm.title}
          </Text>
          {confirm.message ? <Text style={styles.message}>{confirm.message}</Text> : null}
        </BottomSheetScrollView>
        <View style={styles.actions}>
          {orderedButtons(confirm.buttons).map(({ button, index }) => {
            const style = button.style ?? 'default';
            return (
              <Pressable
                key={index}
                testID={`confirm-sheet-button-${index}`}
                accessibilityRole="button"
                accessibilityLabel={button.text}
                onPress={() => confirmController.choose(id, index)}
                style={({ pressed }) => [
                  styles.button,
                  style === 'destructive' && styles.destructiveButton,
                  style === 'cancel' && styles.cancelButton,
                  pressed && styles.pressed,
                ]}
              >
                <Text
                  style={[
                    styles.buttonText,
                    style === 'destructive' && styles.destructiveText,
                    style === 'cancel' && styles.cancelText,
                  ]}
                >
                  {button.text}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
    </BottomSheet>
  );
}

/** Draws the head of the app-wide confirmation queue as a bottom sheet. */
export function ConfirmSheet() {
  const confirm = useSyncExternalStore(
    confirmController.subscribe,
    confirmController.getSnapshot,
    confirmController.getSnapshot,
  );
  return confirm ? <ConfirmSheetView key={confirm.id} confirm={confirm} /> : null;
}

const styles = StyleSheet.create({
  body: {
    flexShrink: 1,
    paddingHorizontal: spacing.xl,
    paddingTop: spacing.md,
  },
  copy: {
    flexGrow: 0,
    flexShrink: 1,
  },
  copyContent: {
    gap: spacing.md,
  },
  title: {
    color: colors.textPrimary,
    fontSize: fonts.sizeLg,
    fontWeight: '700',
  },
  message: {
    color: colors.textSecondary,
    fontSize: fonts.sizeMd,
    lineHeight: 20,
  },
  actions: {
    gap: spacing.md,
    marginTop: spacing.lg,
  },
  button: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.borderStrong,
    borderRadius: radii.md,
    borderWidth: 1,
    justifyContent: 'center',
    minHeight: 48,
    paddingHorizontal: spacing.xl,
  },
  destructiveButton: {
    backgroundColor: 'rgba(255, 68, 68, 0.14)',
    borderColor: 'rgba(255, 68, 68, 0.45)',
  },
  cancelButton: {
    backgroundColor: 'transparent',
    borderColor: colors.borderSubtle,
  },
  pressed: {
    opacity: 0.7,
  },
  buttonText: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '600',
  },
  destructiveText: {
    color: colors.statusFail,
  },
  cancelText: {
    color: colors.textSecondary,
  },
});
