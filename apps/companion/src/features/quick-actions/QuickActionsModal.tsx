import React, { useEffect, useRef } from 'react';
import { Modal, type ModalProps, Platform } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';

import type { CompanionViewLocation } from '@farmslot/protocol/surfaces/view-links';

import { GatewayConnectionIndicator } from '../../components/GatewayConnectionIndicator';
import { ModalFeedbackSlot } from '../../components/modal-feedback-slot';
import { withConfirmBack } from '../../lib/feedback';

import { FloatingQuickActions } from './FloatingQuickActions';
import { useOptionalQuickActions } from './quick-actions-context';

interface QuickActionsModalProps extends Omit<ModalProps, 'onRequestClose'> {
  onRequestClose?: () => void;
  sharedView?: CompanionViewLocation;
}

const unavailableOverlay: CompanionViewLocation = { pathname: '/unmapped-overlay', params: {} };

function ModalOutlet({
  sharedView,
  close,
}: {
  sharedView?: CompanionViewLocation;
  close?: () => void;
}) {
  const context = useOptionalQuickActions();
  const owner = useRef(Symbol('modal quick actions')).current;
  const register = context?.registerOutlet;
  useEffect(() => register?.(owner), [owner, register]);
  if (!context || context.activeOutlet !== owner) return null;
  return (
    <>
      <FloatingQuickActions selection={sharedView ?? unavailableOverlay} beforeVoice={close} />
      {Platform.OS === 'android' ? <GatewayConnectionIndicator inModal /> : null}
    </>
  );
}

/** Routes the one shared control into the native modal's window. */
export function QuickActionsModal({
  children,
  sharedView,
  onRequestClose,
  ...props
}: QuickActionsModalProps) {
  return (
    <Modal {...props} onRequestClose={onRequestClose && withConfirmBack(onRequestClose)}>
      <GestureHandlerRootView style={{ flex: 1 }}>
        {children}
        <ModalOutlet sharedView={sharedView} close={onRequestClose} />
        <ModalFeedbackSlot />
      </GestureHandlerRootView>
    </Modal>
  );
}
