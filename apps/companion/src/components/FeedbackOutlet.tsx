import React, { useEffect, useRef, useSyncExternalStore } from 'react';
import { StyleSheet, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';

import { confirmController } from '../lib/confirm';
import { createFeedbackOutletRegistry } from '../lib/feedback-outlets';
import { toastController } from '../lib/toast';

import { ConfirmSheet } from './ConfirmSheet';
import { ModalFeedbackContext } from './modal-feedback-slot';
import { ToastHost } from './ToastHost';

export const feedbackOutlets = createFeedbackOutletRegistry(() => {
  toastController.clear();
  confirmController.reset();
});

/**
 * Draws toasts and confirmations when it is the newest mounted outlet. The root layout mounts the
 * `base` one; every open native modal mounts another through `<ModalFeedbackSlot>`.
 */
export function FeedbackOutlet({ base = false }: { base?: boolean }) {
  const owner = useRef(Symbol('feedback outlet')).current;
  useEffect(() => feedbackOutlets.register(owner, { base }), [base, owner]);
  const active = useSyncExternalStore(
    feedbackOutlets.subscribe,
    feedbackOutlets.getActive,
    feedbackOutlets.getActive,
  );
  const confirming = useConfirmOpen();
  if (active !== owner) return null;
  // Its own gesture root, so a modal without one can still host the sheet; nested roots defer.
  // Above every banner, and modal for VoiceOver while a confirmation is up.
  return (
    <GestureHandlerRootView
      pointerEvents="box-none"
      style={styles.layer}
      accessibilityViewIsModal={confirming}
    >
      <ConfirmSheet />
      <ToastHost />
    </GestureHandlerRootView>
  );
}

function useConfirmOpen() {
  return (
    useSyncExternalStore(
      confirmController.subscribe,
      confirmController.getSnapshot,
      confirmController.getSnapshot,
    ) !== null
  );
}

function ModalFeedbackOutlet() {
  return <FeedbackOutlet />;
}

/**
 * The app root: mounts the base outlet after the app tree, so it draws above every screen and
 * outlives workspace switches, and hands native modals their own outlet.
 */
export function FeedbackRootView({ children }: { children: React.ReactNode }) {
  const confirming = useConfirmOpen();
  return (
    <GestureHandlerRootView style={styles.fill}>
      <ModalFeedbackContext.Provider value={ModalFeedbackOutlet}>
        {/* Screen readers skip the app behind an open confirmation. */}
        <View style={styles.fill} aria-hidden={confirming}>
          {children}
        </View>
        <FeedbackOutlet base />
      </ModalFeedbackContext.Provider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  fill: {
    flex: 1,
  },
  layer: {
    bottom: 0,
    elevation: 1000,
    left: 0,
    position: 'absolute',
    right: 0,
    top: 0,
    zIndex: 1000,
  },
});
