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

export const idb = (...args) =>
  execFileSync('idb', ['ui', ...args, '--udid', process.env.DEMO_SIMULATOR], { encoding: 'utf8' });

export const find = (label) =>
  JSON.parse(idb('describe-all')).find(
    (element) => element.type !== 'Application' && label.test(element.AXLabel ?? ''),
  )?.frame;

/** The demo gateway's own record that a phone joined it, rather than what the phone shows. */
export const isPaired = async (call) =>
  (await call('credential.list', {})).credentials.some(({ origin }) => origin === 'paired');

/** Returns once the phone is on this run's gateway. The gateway is new, so no older pairing counts. */
export async function pair({ call, until, url, log }) {
  requireDemoSimulator();
  if (!(await isPaired(call))) {
    const pairing = await call('pairing.create', {
      gatewayUrl: url,
      profileName: 'Studio',
      authority: { kind: 'existing-principal', principalId: 'test-automation' },
    });
    const payload = buildGatewayPairingQrPayload(pairing, [{ gatewayUrl: url }]);
    const link = `farmslot://pair?payload=${encodeURIComponent(JSON.stringify(payload))}`;
    simctl('openurl', link);
    log('confirm the pairing on the phone, then open Home');
    await until(() => isPaired(call), 'the phone joined the demo gateway', 180_000);
  }
  await until(() => find(/^Open chat/), 'the waiting chat on Home', 60_000);
  log('paired', process.env.DEMO_SIMULATOR);
}
