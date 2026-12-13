import { useRef } from 'react';

import { type ConnectionHealthState, healthToShow } from '../../lib/connection-liveness';
import { useConnectionStore } from '../../store/connection';
import { useGatewayOutage } from '../../store/gateway-outage';

/** Connection health for display: a drop too short to mention does not change it. */
export function useShownGatewayHealth(): ConnectionHealthState {
  const current = useConnectionStore((s) => s.healthStatus);
  const gatewayUrl = useConnectionStore((s) => s.gatewayUrl);
  const signedOut = useConnectionStore((s) => s.signedOut);
  const outage = useGatewayOutage();

  // The gateway last shown as healthy; another gateway or a new sign-in has to prove itself.
  const provenUrl = useRef<string | null>(null);
  const health = healthToShow(current, !signedOut && provenUrl.current === gatewayUrl, outage);
  provenUrl.current = !signedOut && health === 'healthy' ? gatewayUrl : null;
  return health;
}
