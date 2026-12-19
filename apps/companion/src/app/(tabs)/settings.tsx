import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback } from 'react';

import { withViewState } from '../../components/view-state';
import { SettingsScreen } from '../../features/settings/SettingsScreen';

function SettingsTabRoute() {
  const router = useRouter();
  const {
    sheet: requestedSheet,
    section: requestedSection,
    setting: requestedSetting,
  } = useLocalSearchParams<{
    sheet?: string | string[];
    section?: string | string[];
    setting?: string | string[];
  }>();
  const handleConsumeRequestedSheet = useCallback(() => {
    router.setParams({ sheet: undefined });
  }, [router]);
  const handleConsumeRequestedSetting = useCallback(() => {
    router.setParams({ section: undefined, setting: undefined });
  }, [router]);

  return (
    <SettingsScreen
      requestedSheet={requestedSheet}
      onConsumeRequestedSheet={handleConsumeRequestedSheet}
      requestedSection={requestedSection}
      requestedSetting={requestedSetting}
      onConsumeRequestedSetting={handleConsumeRequestedSetting}
    />
  );
}

export default withViewState(SettingsTabRoute);
