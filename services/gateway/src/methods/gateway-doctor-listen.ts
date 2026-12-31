// Doctor checks on how the gateway is bound: who can reach it, and whether in clear text.
import {
  type GatewayDoctorCheck,
  type GatewayListenInfo,
  plaintextExposureWarning,
} from '@farmslot/protocol';

import { remotePairingBlockedHint } from '../core/listen-address.js';

export function gatewayListenChecks(listen: GatewayListenInfo): GatewayDoctorCheck[] {
  const waiting = (listen.listeners ?? []).filter(({ state }) => state === 'waiting');
  const checks: GatewayDoctorCheck[] = [
    {
      id: 'gateway-listen',
      label: 'Companion LAN pairing',
      ok: listen.remotePairingAllowed,
      warn: !listen.remotePairingAllowed,
      detail: listen.remotePairingAllowed
        ? waiting.some(({ tls }) => !tls)
          ? `waiting to listen on ${listen.host}:${listen.port}`
          : `listening on ${listen.host}:${listen.port} (remote devices can connect)`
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
  for (const { host, port, tls } of waiting) {
    checks.push({
      id: tls ? 'gateway-listener-tls' : 'gateway-listener',
      label: 'Gateway listener',
      ok: false,
      warn: true,
      detail: `${tls ? 'wss' : 'ws'}://${host}:${port} is not open: this machine does not have that address. 127.0.0.1 still works`,
      hint: 'Start Tailscale (or the VPN) that owns the address; the gateway retries by itself. If the address is wrong, run farmslot gateway install --host <address>.',
    });
  }
  return checks;
}
