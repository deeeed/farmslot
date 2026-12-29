import { OnboardingScreen } from '../features/onboarding/OnboardingScreen';

/** The same intro, reopened from Settings at any time. */
export default function SetupGuideRoute() {
  return <OnboardingScreen mode="replay" />;
}
