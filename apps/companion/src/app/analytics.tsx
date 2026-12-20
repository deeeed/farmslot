import { withViewState } from '../components/view-state';
import { AnalyticsScreen } from '../features/analytics/AnalyticsScreen';
import { useAnalyticsController } from '../features/analytics/use-analytics-controller';

function AnalyticsRoute() {
  return <AnalyticsScreen {...useAnalyticsController()} />;
}

export default withViewState(AnalyticsRoute);
