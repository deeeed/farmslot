import { OnboardingScreen } from '../features/onboarding/OnboardingScreen';

/** First launch only: the root layout drops this route once a gateway grants access. */
export default function OnboardingRoute() {
  return <OnboardingScreen mode="first-run" />;
}
