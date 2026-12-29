import { Text, useColorScheme } from 'react-native';

import type { RunDecision } from '@farmslot/protocol';
import type { PublicationGateView } from '@farmslot/review-dispatch';
import { publicationGateColors } from '@farmslot/theme';

import { gateBlockerMessage } from '../../../lib/gate-review';
import { gateActionStyles as styles } from '../styles/gate-actions.styles';

/**
 * The line above the dock's buttons. While approval is withheld from the dock it is the reason,
 * as a banner, so a missing Publish button is explained on every tab.
 */
export function GateActionStatus({
  view,
  decision,
  withheld,
  progress,
}: {
  view: PublicationGateView;
  decision: RunDecision;
  withheld: boolean;
  /** What is being sent right now, in place of the gate's own status. */
  progress: string | null;
}) {
  const appearance = useColorScheme();
  const palette = publicationGateColors[appearance === 'light' ? 'light' : 'dark'];
  if (withheld && !progress) {
    const message = gateBlockerMessage(decision, view.sendBack ? view.status : view.blockedReason);
    return (
      <Text
        testID="companion-gate-review-approve-reason"
        accessibilityRole="alert"
        accessibilityLabel={`Publish withheld: ${message}`}
        numberOfLines={3}
        style={[styles.blocker, { color: palette.warning, borderColor: palette.warning }]}
      >
        {message}
      </Text>
    );
  }
  return (
    <Text
      testID="companion-gate-review-approve-reason"
      accessibilityRole="header"
      accessibilityLabel={view.status}
      numberOfLines={2}
      style={[styles.status, { color: palette.text }]}
    >
      {progress ?? view.status}
    </Text>
  );
}
