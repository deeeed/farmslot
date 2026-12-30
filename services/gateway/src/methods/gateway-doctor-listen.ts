// Doctor checks on how the gateway is bound: who can reach it, and whether in clear text.
import {
  type GatewayDoctorCheck,
  type GatewayListenInfo,
  plaintextExposureWarning,
} from '@farmslot/protocol';

import { remotePairingBlockedHint } from '../core/listen-address.js';

export function gatewayListenChecks(listen: GatewayListenInfo): GatewayDoctorCheck[] {
  const checks: GatewayDoctorCheck[] = [
    {
      id: 'gateway-listen',
      label: 'Companion LAN pairing',
      ok: listen.remotePairingAllowed,
      warn: !listen.remotePairingAllowed,
      detail: listen.remotePairingAllowed
        ? `listening on ${listen.host}:${listen.port} (remote devices can connect)`
        : remotePairingBlockedHint(listen.host, listen.port),
      hint: listen.remotePairingAllowed
        ? undefined
        : 'Restart with GATEWAY_HOST=0.0.0.0 (yarn farmdev with an activated credential store) or run farmslot up.',
    },
  ];
  const exposure = plaintextExposureWarning(listen);
  if (exposure) {
    checks.push({
      id: 'gateway-plaintext',
      label: 'Gateway transport encryption',
      ok: false,
      warn: true,
      ...exposure,
    });
  }
  return checks;
}
