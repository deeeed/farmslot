import { useSyncExternalStore } from 'react';

import { useConnectionStore } from './connection';

const noOutage = { subscribe: () => () => undefined, isShown: () => false, isBrief: () => false };

/** The drop being recovered from: too short to mention yet (`brief`), or worth mentioning. */
export function useGatewayOutage(): { brief: boolean; shown: boolean } {
  const outage = useConnectionStore((s) => s.client?.outage) ?? noOutage;
  // Every start and quiet end of a drop changes the connection status too, which renders again.
  useConnectionStore((s) => s.status);
  const shown = useSyncExternalStore(outage.subscribe, outage.isShown);
  return { brief: outage.isBrief(), shown };
}
