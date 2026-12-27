// Pairs the simulator in DEMO_SIMULATOR with the demo gateway, through the app's own link. Create it with
// `xcrun simctl create "Farmslot demo" "iPhone 17 Pro"` and install Companion, so it holds no other profile.
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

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

const APP = 'net.siteed.farmslot';

/** What the script's Android chat asks to run. */
export const COMMAND = /adb install -r audiolab-demo\.apk/;

/**
 * Restarts the app and opens the waiting chat by its id. Only this run's gateway knows that id, so the
 * chat proves which farm the phone shows. Without the restart, first-run dialogs hide the screen from idb.
 */
export async function showsDemoChat({ sessions }) {
  const restart = ['simctl', 'launch', '--terminate-running-process'];
  execFileSync('xcrun', [...restart, process.env.DEMO_SIMULATOR, APP]);
  await delay(2500);
  const id = encodeURIComponent(sessions.android.id);
  simctl('openurl', `farmslot://view/#native?sessionId=${id}&executionNodeId=local`);
  for (let tries = 0; tries < 15; tries += 1) {
    if (find(COMMAND)) return true;
    await delay(1000);
  }
  return false;
}

/** Returns once the phone shows this run's farm. Asks again if an earlier try did not get there. */
export async function pair(ctx) {
  const { call, until, url, log } = ctx;
  requireDemoSimulator();
  if (await showsDemoChat(ctx)) return;
  const started = new Date().toISOString();
  const pairing = await call('pairing.create', {
    gatewayUrl: url,
    profileName: 'Studio',
    authority: { kind: 'existing-principal', principalId: 'test-automation' },
  });
  const payload = buildGatewayPairingQrPayload(pairing, [{ gatewayUrl: url }]);
  const link = `farmslot://pair?payload=${encodeURIComponent(JSON.stringify(payload))}`;
  simctl('openurl', link);
  log('confirm the pairing on the phone, then close its first-run dialogs');
  const paired = async () =>
    (await call('credential.list', {})).credentials.some(
      ({ origin, createdAt }) => origin === 'paired' && createdAt >= started,
    );
  await until(paired, 'the phone joined the demo gateway', 180_000);
  await delay(10_000); // The app still has to save and open the profile before it may restart.
  // Dialogs and the pairing screen can swallow the link, so it opens again until the chat shows.
  await until(() => showsDemoChat(ctx), 'the demo farm on the phone', 180_000);
  log('paired', process.env.DEMO_SIMULATOR);
}
