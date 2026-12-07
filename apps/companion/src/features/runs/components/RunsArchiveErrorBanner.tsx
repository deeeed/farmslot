import React from 'react';
import { Pressable, Text, View } from 'react-native';

import { runsScreenStyles as styles } from '../styles/runs-screen.styles';

export interface RunsArchiveErrorBannerProps {
  message: string;
  onDismiss: () => void;
}

export const RunsArchiveErrorBanner = React.memo(function RunsArchiveErrorBanner({
  message,
  onDismiss,
}: RunsArchiveErrorBannerProps) {
  return (
    <View testID="companion-runs-archive-error" style={styles.archiveErrorBanner}>
      <Text style={styles.archiveErrorText}>{message}</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Dismiss archive error"
        onPress={onDismiss}
      >
        <Text style={styles.archiveErrorDismiss}>Dismiss</Text>
      </Pressable>
    </View>
  );
});
