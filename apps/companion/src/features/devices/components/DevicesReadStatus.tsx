import { ResourceReadStatus } from '../../../components/ResourceReadStatus';
import type { DevicesScreenModel } from '../use-devices-controller';

export function DevicesReadStatus({ screen: { state, actions } }: { screen: DevicesScreenModel }) {
  if (state.refusal) return null;
  return (
    <ResourceReadStatus
      observation={state.observation}
      label="devices"
      notice={state.notice}
      onRetry={actions.refresh}
      collapseWhenIdle
    />
  );
}
