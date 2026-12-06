import { memo, useCallback } from 'react';
import { Pressable, Text, View } from 'react-native';

import type { NativeSessionInfo } from '@farmslot/protocol';

import { nativeStyles as styles } from '../styles/native-conversation.styles';
import type { useNativeConversationController } from '../use-native-conversation-controller';

import { NativeProfilePicker } from './NativeProfilePicker';

type Controller = ReturnType<typeof useNativeConversationController>;

export interface NativeConversationResumeFooterProps {
  resumeViewModel: Controller['viewModel']['resume'];
  resumeActions: Controller['actions']['resume'];
  readOnly: boolean;
  transparentBackground: boolean;
  onSelect: (session: NativeSessionInfo) => void;
}

/**
 * Memoized footer shown for closed resumable conversations, displaying the locked
 * saved configuration profile and the Resume conversation CTA.
 */
export const NativeConversationResumeFooter = memo(function NativeConversationResumeFooter({
  resumeViewModel,
  resumeActions,
  readOnly,
  transparentBackground,
  onSelect,
}: NativeConversationResumeFooterProps) {
  const handleResume = useCallback(() => {
    void resumeActions.resume().then((session) => {
      if (session) onSelect(session);
    });
  }, [resumeActions, onSelect]);

  return (
    <View
      testID="companion-native-resume-footer"
      style={[styles.composer, transparentBackground && styles.composerTransparent]}
    >
      {readOnly ? (
        <Text testID="companion-native-read-only" style={styles.muted}>
          Read-only: no live input owner
        </Text>
      ) : null}
      <NativeProfilePicker
        viewModel={resumeViewModel.profiles}
        actions={resumeActions.profiles}
        disabled={resumeViewModel.busy}
        locked
      />
      <Pressable
        testID="companion-native-resume"
        accessibilityRole="button"
        style={styles.button}
        accessibilityState={{ disabled: !resumeViewModel.ready }}
        disabled={!resumeViewModel.ready}
        onPress={handleResume}
      >
        <Text style={styles.buttonText}>
          {resumeViewModel.busy ? 'Resuming…' : 'Resume conversation'}
        </Text>
      </Pressable>
    </View>
  );
});
