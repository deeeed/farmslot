import type { ComponentProps } from 'react';
import { Text, View } from 'react-native';

import { baseStyles } from '../../../lib/theme';
import { runDetailStyles as styles } from '../styles/run-detail.styles';

import { RunVisualProofPanel } from './RunVisualProofPanel';

/** What the Evidence tab opens with: the captures, or why a pinned snapshot has none to show. */
export function RunEvidenceLead({
  unavailableReason,
  awaitingPinnedReport,
  ...proof
}: ComponentProps<typeof RunVisualProofPanel> & {
  unavailableReason: string | null;
  awaitingPinnedReport: boolean;
}) {
  if (unavailableReason)
    return (
      <View style={styles.section} testID="companion-pinned-evidence-unavailable">
        <Text style={styles.errorText}>{unavailableReason}</Text>
      </View>
    );
  if (awaitingPinnedReport)
    return (
      <View style={styles.section} testID="companion-pinned-evidence-loading">
        <Text style={baseStyles.textSecondary}>Loading pinned evidence snapshot…</Text>
      </View>
    );
  return <RunVisualProofPanel {...proof} />;
}
