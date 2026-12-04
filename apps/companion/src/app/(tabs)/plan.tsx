import React from 'react';

import { withViewState } from '../../components/view-state';
import PlanScreen from '../../features/planning/PlanScreen';
import { usePlanController } from '../../features/planning/use-plan-controller';

function PlanRoute() {
  return <PlanScreen screen={usePlanController()} />;
}

export default withViewState(PlanRoute);
