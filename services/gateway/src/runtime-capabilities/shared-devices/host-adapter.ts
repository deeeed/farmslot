import type { SharedDeviceHostAdapter, SharedDeviceHostContext } from './handoff.js';
import { createAndroidAdapter } from './host-adapter-android.js';
import type { HostExec } from './host-adapter-common.js';
import { createSimulatorAdapter } from './host-adapter-ios.js';

export type { HostExec } from './host-adapter-common.js';

/** One adapter that dispatches on the device class of the window it serves. */
export function createSharedDeviceHostAdapter(exec: HostExec): SharedDeviceHostAdapter {
  const simulator = createSimulatorAdapter(exec);
  const android = createAndroidAdapter(exec);
  const pick = (context: SharedDeviceHostContext) =>
    context.device.deviceClass === 'ios-simulator' ? simulator : android;
  return {
    runStep: (step, context) => pick(context).runStep(step, context),
    check: (check, context) => pick(context).check(check, context),
    clearMarker: (context) => pick(context).clearMarker(context),
  };
}
