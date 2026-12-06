import React from 'react';

import { withViewState } from '../../components/view-state';
import { RunsScreen } from '../../features/runs/RunsScreen';

function RunsTabRoute() {
  return <RunsScreen />;
}

export default withViewState(RunsTabRoute);
