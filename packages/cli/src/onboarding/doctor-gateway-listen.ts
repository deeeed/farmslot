// Doctor checks on how the local gateway is bound: who can reach it, and whether in clear text.
import { type GatewayListenInfo, plaintextExposureWarning } from '@farmslot/protocol';

import type { DoctorCheck } from './doctor.js';

export function gatewayListenChecks(listen: GatewayListenInfo): DoctorCheck[] {
  const waiting = (listen.listeners ?? []).filter(({ state }) => state === 'waiting');
  const verb = waiting.some(({ tls }) => !tls) ? 'waiting to listen' : 'listening';
  const checks: DoctorCheck[] = [
    {
      name: 'companion LAN pairing',
      ok: listen.remotePairingAllowed,
      warn: !listen.remotePairingAllowed,
      detail: listen.remotePairingAllowed
        ? `gateway ${verb} on ${listen.host}:${listen.port}`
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
  for (const { host, port, tls } of waiting) {
    checks.push({
      name: 'gateway listener',
      ok: false,
      warn: true,
      detail: `${tls ? 'wss' : 'ws'}://${host}:${port} is not open: this machine does not have that address. 127.0.0.1 still works`,
      hint: 'Start Tailscale (or the VPN) that owns the address; the gateway retries by itself. If the address is wrong, run farmslot gateway install --host <address>',
    });
  }
  return checks;
}
