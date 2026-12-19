import { Pressable, Text, View } from 'react-native';

import {
  nativeHistoryLimitText,
  type NativeHistoryWindowSummary,
} from '@farmslot/protocol/client-cache';

import { outlineStyles as styles } from '../styles/native-outline.styles';

/** The top of the loaded history: a page that failed, or where loading older ones stops. */
export function NativeHistoryEdge({
  history,
  onRetry,
  onShowStart,
}: {
  history?: NativeHistoryWindowSummary;
  onRetry: () => void;
  onShowStart: () => void;
}) {
  const limit = nativeHistoryLimitText(history);
  if (!limit && !history?.earlierError) return null;
  return (
    <View style={styles.historyEdge}>
      {history?.earlierError ? (
        <>
          <Text testID="companion-native-earlier-error" style={styles.error}>
            {`Earlier messages did not load: ${history.earlierError}`}
          </Text>
          <Pressable
            testID="companion-native-earlier-retry"
            accessibilityRole="button"
            style={styles.button}
            onPress={onRetry}
          >
            <Text style={styles.text}>Retry</Text>
          </Pressable>
        </>
      ) : null}
      {limit ? <Text style={styles.muted}>{limit}</Text> : null}
      {history?.atCapacity ? (
        <Pressable
          testID="companion-native-jump-to-start"
          accessibilityRole="button"
          style={styles.button}
          onPress={onShowStart}
        >
          <Text style={styles.text}>Show the start instead</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
