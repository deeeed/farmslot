import { Redirect } from 'expo-router';

import { OnboardingScreen } from '../features/onboarding/OnboardingScreen';
import { useWorkspaceRenderAccess } from '../lib/use-workspace-render-access';

/** First launch only. A pairing link opened over it leaves it in the stack, so Back passes through. */
export default function OnboardingRoute() {
  const access = useWorkspaceRenderAccess();
  if (access !== 'none') return <Redirect href="/" />;
  return <OnboardingScreen mode="first-run" />;
}
