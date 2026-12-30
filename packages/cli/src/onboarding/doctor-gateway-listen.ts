// Doctor checks on how the local gateway is bound: who can reach it, and whether in clear text.
import { type GatewayListenInfo, plaintextExposureWarning } from '@farmslot/protocol';

import type { DoctorCheck } from './doctor.js';

export function gatewayListenChecks(listen: GatewayListenInfo): DoctorCheck[] {
  const checks: DoctorCheck[] = [
    {
      name: 'companion LAN pairing',
      ok: listen.remotePairingAllowed,
      warn: !listen.remotePairingAllowed,
      detail: listen.remotePairingAllowed
        ? `gateway listening on ${listen.host}:${listen.port}`
        : `gateway listening on ${listen.host}:${listen.port} — phones on the LAN cannot connect`,
      hint: listen.remotePairingAllowed
        ? undefined
        : 'Restart with GATEWAY_HOST=0.0.0.0 (yarn farmdev with an activated credential store) or run farmslot up',
    },
  ];
  const exposure = plaintextExposureWarning(listen);
  if (exposure) {
    checks.push({ name: 'gateway transport encryption', ok: false, warn: true, ...exposure });
  }
  return checks;
}
