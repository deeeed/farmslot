import { memo } from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  formatInlineLiveSessionCost,
  type LiveSessionUsage,
  type NativeSessionAnalytics,
} from '@farmslot/protocol';

import { analyticsStyles } from '../styles/native-analytics.styles';

export interface NativeSessionCostPillProps {
  analytics?: NativeSessionAnalytics | null;
  liveUsage?: LiveSessionUsage | null;
  model?: string | null;
  onPress?: () => void;
}

/**
 * Compact inline live session cost pill for Companion Chat header.
 * Displays exact reported USD (`$0.42`) or reference-rate estimate (`~$0.42`),
 * and stays hidden for local-free or unavailable sessions.
 */
export const NativeSessionCostPill = memo(function NativeSessionCostPill({
  analytics,
  liveUsage,
  model,
  onPress,
}: NativeSessionCostPillProps) {
  const cost = formatInlineLiveSessionCost({ analytics, liveUsage, model });
  if (!cost) return null;

  const text = (
    <Text
      style={[
        analyticsStyles.sessionCostPillText,
        cost.estimated && analyticsStyles.sessionCostPillTextEstimated,
      ]}
    >
      {cost.label}
    </Text>
  );

  if (!onPress) {
    return (
      <View
        testID="companion-native-session-cost"
        accessible
        accessibilityLabel={cost.description}
        style={analyticsStyles.sessionCostPill}
      >
        {text}
      </View>
    );
  }

  return (
    <Pressable
      testID="companion-native-session-cost"
      accessibilityRole="button"
      accessibilityLabel={`${cost.description}. Tap for session analytics.`}
      style={analyticsStyles.sessionCostPill}
      onPress={onPress}
    >
      {text}
    </Pressable>
  );
});
