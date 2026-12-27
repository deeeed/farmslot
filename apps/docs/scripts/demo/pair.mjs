// Pairs the simulator in DEMO_SIMULATOR with the demo gateway, through the app's own link. Create it with
// `xcrun simctl create "Farmslot demo" "iPhone 17 Pro"` and install Companion, so it holds no other profile.
// An Android emulator works too. Name its AVD "farmslot-demo" and pass its serial, such as emulator-5584.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

import { buildGatewayPairingLink, buildGatewayPairingQrPayload } from '@farmslot/protocol';

const APP = 'net.siteed.farmslot';
export const isAndroid = /^emulator-\d+$/.test(process.env.DEMO_SIMULATOR ?? '');

/** The connection to the checked emulator. A serial can pass to another emulator, a transport id cannot. */
let transport;
const adb = (...args) => execFileSync('adb', ['-t', transport, ...args]);

/** Only a simulator made for the demo is driven, so an operator's own app is never shown or tapped. */
export function requireDemoSimulator() {
  if (isAndroid) {
    const devices = execFileSync('adb', ['devices', '-l'], { encoding: 'utf8' }).split('\n');
    const device = devices.find((line) => line.startsWith(`${process.env.DEMO_SIMULATOR} `));
    transport = device?.match(/transport_id:(\d+)/)?.[1];
    if (
      !transport ||
      adb('shell', 'getprop', 'ro.boot.qemu.avd_name').toString().trim() !== 'farmslot-demo'
    )
      throw new Error('DEMO_SIMULATOR must be the serial of a new emulator named "farmslot-demo"');
    return;
  }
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

const shows = (label) =>
  isAndroid
    ? label.test(adb('exec-out', 'uiautomator', 'dump', '/dev/tty').toString())
    : Boolean(find(label));

export const openLink = (link) =>
  isAndroid
    ? adb(
        'shell',
        `am start -a android.intent.action.VIEW -d '${link.replaceAll("'", '%27')}' ${APP}`,
      )
    : simctl('openurl', link);

export const still = (file) =>
  isAndroid
    ? writeFileSync(file, adb('exec-out', 'screencap', '-p'))
    : simctl('io', 'screenshot', file);

function restart() {
  if (isAndroid) return adb('shell', 'am', 'force-stop', APP);
  const launch = ['simctl', 'launch', '--terminate-running-process'];
  return execFileSync('xcrun', [...launch, process.env.DEMO_SIMULATOR, APP]);
}

/** What the script's waiting chat asks to run. */
export const COMMAND = /install .*audiolab-demo\.ap[kp]/;

/**
 * Restarts the app and opens the waiting chat by its id. Only this run's gateway knows that id, so the
 * chat proves which farm the phone shows. Without the restart, first-run dialogs hide the screen from idb.
 */
export async function showsDemoChat({ sessions }) {
  restart();
  await delay(2500);
  const id = encodeURIComponent(sessions.android.id);
  openLink(`farmslot://view/#native?sessionId=${id}&executionNodeId=local`);
  for (let tries = 0; tries < 15; tries += 1) {
    if (shows(COMMAND)) return true;
    await delay(1000);
  }
  return false;
}

/** Returns once the phone shows this run's farm. Asks again if an earlier try did not get there. */
export async function pair(ctx) {
  const { call, until, url, log } = ctx;
  requireDemoSimulator();
  const { port } = new URL(url);
  if (isAndroid) adb('reverse', `tcp:${port}`, `tcp:${port}`);
  if (await showsDemoChat(ctx)) return;
  const started = new Date().toISOString();
  const pairing = await call('pairing.create', {
    gatewayUrl: url,
    profileName: 'Studio',
    authority: { kind: 'existing-principal', principalId: 'test-automation' },
  });
  const payload = buildGatewayPairingQrPayload(pairing, [{ gatewayUrl: url }]);
  openLink(buildGatewayPairingLink(payload));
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
