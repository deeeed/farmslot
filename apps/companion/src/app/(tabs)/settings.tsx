import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback } from 'react';

import { withViewState } from '../../components/view-state';
import { SettingsScreen } from '../../features/settings/SettingsScreen';

function SettingsTabRoute() {
  const router = useRouter();
  const { sheet: requestedSheet } = useLocalSearchParams<{ sheet?: string | string[] }>();
  const handleConsumeRequestedSheet = useCallback(() => {
    router.setParams({ sheet: undefined });
  }, [router]);

  return (
    <SettingsScreen
      requestedSheet={requestedSheet}
      onConsumeRequestedSheet={handleConsumeRequestedSheet}
    />
  );
}

export default withViewState(SettingsTabRoute);
