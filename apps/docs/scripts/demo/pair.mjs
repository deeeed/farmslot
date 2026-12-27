// Pairs the simulator named by DEMO_SIMULATOR with the demo gateway, through the app's own link.
import { execFileSync } from 'node:child_process';

import { buildGatewayPairingQrPayload } from '@farmslot/protocol';

export const simctl = (command, ...args) =>
  execFileSync('xcrun', ['simctl', command, process.env.DEMO_SIMULATOR, ...args]);

export async function capture({ call, url, log }) {
  const pairing = await call('pairing.create', {
    gatewayUrl: url,
    profileName: 'Studio',
    authority: { kind: 'existing-principal', principalId: 'test-automation' },
  });
  const payload = buildGatewayPairingQrPayload(pairing, [{ gatewayUrl: url }]);
  const link = `farmslot://pair?payload=${encodeURIComponent(JSON.stringify(payload))}`;
  simctl('openurl', link);
  log('paired', process.env.DEMO_SIMULATOR);
}
