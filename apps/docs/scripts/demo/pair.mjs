// Pairs the simulator in DEMO_SIMULATOR with the demo gateway, through the app's own link. Create it with
// `xcrun simctl create "Farmslot demo" "iPhone 17 Pro"` and install Companion, so it holds no other profile.
import { execFileSync } from 'node:child_process';

import { buildGatewayPairingQrPayload } from '@farmslot/protocol';

/** Only a simulator made for the demo is driven, so an operator's own app is never shown or tapped. */
export function requireDemoSimulator() {
  const { devices } = JSON.parse(execFileSync('xcrun', ['simctl', 'list', 'devices', '--json']));
  const device = Object.values(devices)
    .flat()
    .find(({ udid }) => udid === process.env.DEMO_SIMULATOR);
  if (device?.name !== 'Farmslot demo')
    throw new Error('DEMO_SIMULATOR must be the id of a new simulator named "Farmslot demo"');
}

export const simctl = (command, ...args) =>
  execFileSync('xcrun', ['simctl', command, process.env.DEMO_SIMULATOR, ...args]);

export async function capture({ call, url, log }) {
  requireDemoSimulator();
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
