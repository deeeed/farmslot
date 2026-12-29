import { Redirect, useRoute } from 'expo-router';
import { useEffect } from 'react';

import { firstRunDestination } from '../features/onboarding/onboarding-model';
import { useStoredStack } from '../hooks/useStoredStack';
import { isStoreScreenshotMode } from '../lib/store-screenshot-mode';
import { useStartupRunRedirect } from '../lib/use-startup-run-destination';
import { useWorkspaceRenderAccess } from '../lib/use-workspace-render-access';
import { workspaceHome } from '../lib/workspace-access';
import { useConnectionStore } from '../store/connection';
import { useOnboardingStore } from '../store/onboarding';

export default function Index() {
  const access = useWorkspaceRenderAccess();
  const status = useConnectionStore((state) => state.status);
  const client = useConnectionStore((state) => state.client);
  const initializing = useConnectionStore((state) => state.initializing);
  const profileCount = useConnectionStore((state) => state.profiles.length);
  const onboardingSeen = useOnboardingStore((state) => state.seen);
  const hydrateOnboarding = useOnboardingStore((state) => state.hydrate);
  const { key } = useRoute();
  const stored = useStoredStack((state) => state.routes.some((route) => route.key === key));
  const handlingStartup = useStartupRunRedirect(access, stored);
  useEffect(() => void hydrateOnboarding(), [hydrateOnboarding]);
  if (handlingStartup || !stored) return null;
  if (!client || initializing || (status === 'connecting' && access === 'none')) return null;
  const firstRun = firstRunDestination({
    access,
    profileCount,
    onboardingSeen,
    storeScreenshotMode: isStoreScreenshotMode,
  });
  if (firstRun === 'pending') return null;
  return <Redirect href={firstRun ?? workspaceHome(access)} />;
}
