import { Stack } from 'expo-router';

import { withViewState } from '../components/view-state';
import DispatchQueueScreen from '../features/planning/DispatchQueueScreen';
import { useDispatchQueueController } from '../features/planning/use-dispatch-queue-controller';

function DispatchQueueRoute() {
  return (
    <>
      {/* The screen draws its own collapsible header. */}
      <Stack.Screen options={{ headerShown: false }} />
      <DispatchQueueScreen screen={useDispatchQueueController()} />
    </>
  );
}

export default withViewState(DispatchQueueRoute);
