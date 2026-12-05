import { useEffect, useState } from 'react';
import { Text, View } from 'react-native';

import type { NativeSessionInfo } from '@farmslot/protocol';
import { type NativeWork, nativeWorkLabel } from '@farmslot/protocol/client-cache';

import { LivePulseDot } from '../../../components/ui/LivePulseDot';
import { colors } from '../../../lib/theme';
import { nativeStyles as styles } from '../styles/native-conversation.styles';

/**
 * The session state, or how long its turn has run and its current tool, on one line.
 * It ticks on its own, so the conversation does not re-render every second.
 */
export function NativeSessionState({
  state,
  work,
}: {
  state: NativeSessionInfo['state'];
  work?: NativeWork;
}) {
  const running = state === 'running';
  const working = running ? work : undefined;
  const [now, setNow] = useState(Date.now);
  const ticking = working !== undefined;
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return (
    <View style={styles.sessionStateRow}>
      {running ? (
        <LivePulseDot testID="companion-native-live-dot" color={colors.statusOk} active size={6} />
      ) : null}
      <Text
        testID="companion-native-session-state"
        style={styles.sessionStateText}
        numberOfLines={1}
        ellipsizeMode="tail"
      >
        {working ? nativeWorkLabel(working, now) : state}
      </Text>
    </View>
  );
}
