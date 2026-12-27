import { StyleSheet, View } from 'react-native';

import { liveGateParkView, type Run } from '@farmslot/protocol';

import { spacing } from '../../../lib/theme';
import { NativeWorkerLinks } from '../../native-conversation/components/NativeWorkerLinks';

import { RunCostCard } from './RunCostCard';
import { RunEvalProvenanceCard } from './RunEvalProvenanceCard';
import { RunPosturePanel } from './RunPosturePanel';

/** What describes the run rather than proves it: read after the evidence. */
export function RunMetadataSection({
  run,
  posture,
}: {
  run: Run;
  posture: React.ComponentProps<typeof RunPosturePanel>['state'];
}) {
  return (
    <View style={styles.section} testID="companion-run-metadata">
      <RunEvalProvenanceCard run={run} />
      <NativeWorkerLinks run={run} />
      <RunPosturePanel
        state={posture}
        gatePark={liveGateParkView(run)}
        reserveFor={run.resourcePosture}
      />
      <RunCostCard run={run} />
    </View>
  );
}

const styles = StyleSheet.create({
  section: { gap: spacing.lg, marginBottom: spacing.xl },
});
