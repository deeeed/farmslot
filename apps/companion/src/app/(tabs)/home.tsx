import React from 'react';

import { withViewState } from '../../components/view-state';
import { ProgressHomeScreen } from '../../features/progress-home/ProgressHomeScreen';

function HomeTabRoute() {
  return <ProgressHomeScreen />;
}

export default withViewState(HomeTabRoute);
