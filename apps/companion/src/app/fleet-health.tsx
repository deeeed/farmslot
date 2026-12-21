import { Redirect, Stack } from 'expo-router';

import { withViewState } from '../components/view-state';
import { FleetHealthScreen } from '../features/fleet-health/FleetHealthScreen';
import { useWorkspaceRenderAccess } from '../lib/use-workspace-render-access';

function FleetHealthRoute() {
  // This route is auto-discovered, outside the layout's farm-only group.
  if (useWorkspaceRenderAccess() !== 'farm') return <Redirect href="/" />;
  return (
    <>
      {/* The screen draws its own collapsible header. */}
      <Stack.Screen options={{ headerShown: false }} />
      <FleetHealthScreen />
    </>
  );
}

export default withViewState(FleetHealthRoute);
