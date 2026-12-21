import { Redirect, Stack } from 'expo-router';

import { FallbackHeaderBack } from '../components/FallbackHeaderBack';
import { withViewState } from '../components/view-state';
import { FleetHealthScreen } from '../features/fleet-health/FleetHealthScreen';
import { useWorkspaceRenderAccess } from '../lib/use-workspace-render-access';

function FleetHealthRoute() {
  // This route is auto-discovered, outside the layout's farm-only group.
  if (useWorkspaceRenderAccess() !== 'farm') return <Redirect href="/" />;
  return (
    <>
      <Stack.Screen
        options={{
          title: 'Fleet health',
          headerLeft: () => <FallbackHeaderBack fallbackHref="/(tabs)/fleet" />,
        }}
      />
      <FleetHealthScreen />
    </>
  );
}

export default withViewState(FleetHealthRoute);
