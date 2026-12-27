import { withViewState } from '../components/view-state';
import { EvalsScreen } from '../features/evals/EvalsScreen';
import { useEvalsController } from '../features/evals/use-evals-controller';

function EvalsRoute() {
  return <EvalsScreen {...useEvalsController()} />;
}

export default withViewState(EvalsRoute);
