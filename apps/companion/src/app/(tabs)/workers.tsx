import React from 'react';

import { withViewState } from '../../components/view-state';
import { WorkersScreen } from '../../features/workers/WorkersScreen';

function WorkersTabRoute() {
  return <WorkersScreen />;
}

export default withViewState(WorkersTabRoute);
