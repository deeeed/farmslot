import React, { useEffect, useRef, useSyncExternalStore } from 'react';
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
  if (active !== owner) return null;
  return (
    <>
      <ConfirmSheet />
      <ToastHost />
    </>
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
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <ModalFeedbackContext.Provider value={ModalFeedbackOutlet}>
        {children}
        <FeedbackOutlet base />
      </ModalFeedbackContext.Provider>
    </GestureHandlerRootView>
  );
}
