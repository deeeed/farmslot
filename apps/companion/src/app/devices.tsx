import { withViewState } from '../components/view-state';
import DevicesScreen from '../features/devices/DevicesScreen';
import { useDevicesController } from '../features/devices/use-devices-controller';

function DevicesRoute() {
  return <DevicesScreen screen={useDevicesController()} />;
}

export default withViewState(DevicesRoute);
