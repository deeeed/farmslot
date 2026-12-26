import React from 'react';
import { Text } from 'react-native';

import type { NativeSessionInfo } from '@farmslot/protocol';

import {
  BottomSheet,
  BottomSheetHeader,
  BottomSheetScrollView,
} from '../../../components/BottomSheet';
import type { NativeLaunchOptionsValue } from '../../native-conversation/components/NativeLaunchOptions';
import { NativeSessionSetup } from '../../native-conversation/components/NativeSessionSetup';
import { useNativeSessionSetup } from '../../native-conversation/use-native-session-setup';
import { homeStyles as styles } from '../styles/progress-home.styles';

/** Lead Off: a message opens a new chat, on the node and model chosen here. */
export function NewChatSheet({
  visible,
  text,
  onClose,
  onStarted,
}: {
  visible: boolean;
  text: string;
  onClose: () => void;
  onStarted: (session: NativeSessionInfo, text: string) => void;
}) {
  const { viewModel, actions } = useNativeSessionSetup(visible);
  const { create, ...choices } = actions;
  // A chat that starts after the sheet is gone would never get its message.
  const close = () => {
    if (!viewModel.creating) onClose();
  };
  const start = async (prompt: string, options: NativeLaunchOptionsValue) => {
    const session = await create(options);
    if (!session) return; // Why is in `viewModel.error`.
    onClose();
    onStarted(session, prompt);
  };
  return (
    <BottomSheet
      visible={visible}
      presentation="modal"
      keyboardAvoiding
      dismissible={!viewModel.creating}
      testID="home-new-chat-sheet"
      accessibilityLabel="New chat"
      onClose={close}
      header={
        <BottomSheetHeader
          title="New Chat"
          subtitle="Lead Mode is off"
          onClose={close}
          closeTestID="home-new-chat-close"
        />
      }
    >
      <BottomSheetScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.sheetBody}
      >
        {viewModel.error ? (
          <Text accessibilityRole="alert" style={styles.error}>
            {viewModel.error}
          </Text>
        ) : null}
        {visible ? (
          <NativeSessionSetup
            viewModel={viewModel}
            actions={choices}
            initialPrompt={text}
            onCreate={(prompt, options) => void start(prompt, options)}
          />
        ) : null}
      </BottomSheetScrollView>
    </BottomSheet>
  );
}
