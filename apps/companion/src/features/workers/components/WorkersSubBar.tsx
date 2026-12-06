import React from 'react';
import { View } from 'react-native';

import type { SegmentedControlOption } from '../../../components/ui/segmented-control-model';
import { SegmentedControl } from '../../../components/ui/SegmentedControl';
import type { SessionTransportFilter, WorkerPaneFilter } from '../../../lib/sessions-screen';
import { workersScreenStyles as styles } from '../styles/workers-screen.styles';

export const WorkersSubBar = React.memo(function WorkersSubBar({
  transportFilter,
  transportOptions,
  workerFilter,
  workerFilterOptions,
  onChangeTransportFilter,
  onChangeWorkerFilter,
}: {
  transportFilter: SessionTransportFilter;
  transportOptions: readonly SegmentedControlOption<SessionTransportFilter>[];
  workerFilter: WorkerPaneFilter;
  workerFilterOptions: readonly SegmentedControlOption<WorkerPaneFilter>[];
  onChangeTransportFilter: (value: SessionTransportFilter) => void;
  onChangeWorkerFilter: (value: WorkerPaneFilter) => void;
}) {
  return (
    <>
      <View style={styles.filterRow}>
        <SegmentedControl
          size="sm"
          options={transportOptions}
          value={transportFilter}
          onChange={onChangeTransportFilter}
          style={styles.segmentedControl}
        />
      </View>
      {transportFilter !== 'native' ? (
        <View style={styles.filterRow}>
          <SegmentedControl
            size="sm"
            options={workerFilterOptions}
            value={workerFilter}
            onChange={onChangeWorkerFilter}
            style={styles.segmentedControl}
          />
        </View>
      ) : null}
    </>
  );
});
