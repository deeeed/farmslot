import { Stack } from 'expo-router';

import { withViewState } from '../components/view-state';
import { useWorkGraphsController } from '../features/planning/use-work-graphs-controller';
import WorkGraphsScreen from '../features/planning/WorkGraphsScreen';

function WorkGraphsRoute() {
  return (
    <>
      {/* The screen draws its own collapsible header. */}
      <Stack.Screen options={{ headerShown: false }} />
      <WorkGraphsScreen screen={useWorkGraphsController()} />
    </>
  );
}

export default withViewState(WorkGraphsRoute);
