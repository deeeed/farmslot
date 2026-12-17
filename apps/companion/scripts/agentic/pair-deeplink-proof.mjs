#!/usr/bin/env node
// pair-deeplink-proof.mjs <step> --port <gateway port>: steps of the pair-via-deeplink recipe.
//
//   launch         open the dev client on Metro and wait until its JS bundle answers, so the
//                  pairing prompt can show (a booted simulator otherwise sits on the launcher)
//   mint --profile tailscale|lan --service <name> [--ttl <s>]
//                  `farmslot pair --link --open` a fresh code onto the leased device; with --ttl
//                  it returns only once the code has expired (its prompt stays open)
//   assert-paired --profile <p> --service <name>
//                  the gateway has a new paired principal + credential, the app is connected as
//                  it over that profile and reads the gateway's slots; then it opens Fleet
//   reopen         relaunch the app (it forgets handled links) and open the spent link again
//   assert-refused the gateway gained no principal since the link was opened
//
// The link holds a single-use code: it lives in a 0600 temp file outside the artifacts and is
// never printed. Output names profiles, principals and slots only.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { prepareDevClient } from './prepare-dev-client.mjs';
import { openCompanionRoute, relaunchCompanionApp } from './verify-password-session-proof.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const option = (name) =>
  process.argv.includes(`--${name}`)
    ? process.argv[process.argv.indexOf(`--${name}`) + 1]
    : undefined;
const port = Number(option('port'));
const artifacts = process.env.RECIPE_ARTIFACTS_DIR ?? process.env.FARMSLOT_RECIPE_ARTIFACTS_DIR;
const statePath = join(artifacts ?? tmpdir(), `pair-deeplink-baseline-${port}.json`);
const linkPath = join(tmpdir(), `farmslot-pair-deeplink-${process.getuid?.()}-${port}.link`);
const sleep = (ms) => new Promise((done) => setTimeout(done, Math.max(0, ms)));
const simulator = process.env.IOS_SIMULATOR;

/** localhost, not 127.0.0.1: the CLI finds its login by the profile URL a default install saves. */
export const proofGatewayUrl = (port) => `ws://localhost:${port}`;

/** The app must be connected over one of the exact URLs its code's invitation carried. */
export function assertInvitedUrl(minted, url) {
  if (!minted.includes(url))
    throw new Error(`App connected over ${url}, not one of the invited [${minted}].`);
}

/** The Metro CDP target of this exact app: never another app's or a generic `node` target. */
export function selectCompanionCdpTarget(targets, bundleId) {
  return targets.find((entry) => entry.appId === bundleId) ?? null;
}

/** True once the app's own JS bundle runs: its connection store exists. */
export const COMPANION_READY_PROBE = `
const r = globalThis.__r;
return Boolean(r?.getModules) && Boolean(Array.from(r.getModules().values())
  .find((m) => m.verboseName?.endsWith('/store/connection.ts'))
  ?.publicModule?.exports?.useConnectionStore?.getState());`;

const cli = resolve(scriptDir, '../../../../packages/cli/bin/farmslot.mjs');
function farmslot(...args) {
  const argv = [cli, '--json', '--url', proofGatewayUrl(port), ...args];
  return JSON.parse(execFileSync(process.execPath, argv, { encoding: 'utf8', timeout: 60_000 }));
}

const identities = () => ({
  ...farmslot('rpc', 'principal.list'),
  ...farmslot('rpc', 'credential.list'),
});

function saveBaseline() {
  const { principals, credentials } = identities();
  const ids = (entries) => entries.map((entry) => entry.id);
  const baseline = { principals: ids(principals), credentials: ids(credentials), minted: [] };
  writeFileSync(statePath, JSON.stringify(baseline));
  return baseline;
}

const cdp = [join(scriptDir, 'cdp-eval.mjs'), '--stdin'];

/** Metro's CDP targets; none while Metro or the app is still starting. */
async function metroTargets(origin) {
  try {
    const response = await fetch(`${origin.replace(/\/$/u, '')}/json/list`);
    return response.ok ? await response.json() : [];
  } catch (error) {
    // Metro refusing the connection is the not-yet-started state the caller polls through.
    if (error?.cause?.code === 'ECONNREFUSED') return [];
    throw error;
  }
}
async function launch() {
  const bundleId = process.env.FARMSLOT_RECIPE_APP_ID ?? 'net.siteed.farmslot.development';
  await prepareDevClient('ios', simulator, bundleId);
  const metro =
    process.env.FARMSLOT_METRO_ORIGIN?.trim() || `http://127.0.0.1:${process.env.METRO_PORT}`;
  for (let attempt = 0; attempt < 240; attempt += 1) {
    const target = selectCompanionCdpTarget(await metroTargets(metro), bundleId);
    if (target) {
      const env = { ...process.env, FARMSLOT_CDP_TARGET_ID: target.id };
      const input = COMPANION_READY_PROBE;
      const probe = spawnSync(process.execPath, cdp, { input, env, encoding: 'utf8' });
      if (probe.status === 0 && probe.stdout.trim() === 'true') return { bundleLoaded: bundleId };
    }
    await sleep(500);
  }
  throw new Error(`The dev client ${bundleId} never loaded its JS bundle from Metro.`);
}

// A profile URL must be one the gateway advertises with that kind: lan is a kind 'lan' ws:// URL
// (never a .ts.net name), tailscale a kind 'tailnet' wss:// URL.
function expectProfile(profile, urls) {
  const [kind, scheme] = profile === 'lan' ? ['lan', 'ws:'] : ['tailnet', 'wss:'];
  const allowed = farmslot('rpc', 'pairing.candidates').candidates.filter(
    (c) =>
      c.kind === kind &&
      c.gatewayUrl.startsWith(scheme) &&
      /\.ts\.net[:/]/u.test(c.gatewayUrl) === (kind === 'tailnet'),
  );
  const known = new Set(allowed.map((c) => c.gatewayUrl));
  if (!urls.length || !urls.every((url) => known.has(url)))
    throw new Error(`Expected ${profile} (kind ${kind}) URLs, got ${urls}.`);
}
async function mint() {
  const baseline = saveBaseline();
  const profile = option('profile');
  const args = ['pair', '--new-service', option('service'), '--role', 'admin'];
  args.push('--scheme', process.env.APP_SCHEME ?? 'farmslot-development');
  args.push('--open', `ios-sim:${simulator}`);
  if (profile === 'lan') args.push('--lan', '--plaintext');
  const ttl = option('ttl');
  const envelope = farmslot(...args, ...(ttl ? ['--ttl', ttl] : []));
  if (envelope.status !== 'ok') throw new Error(`farmslot pair: ${envelope.error.message}`);
  const { link, opened, payload } = envelope.data;
  const urls = payload.profiles.map((entry) => entry.url);
  expectProfile(profile, urls);
  writeFileSync(statePath, JSON.stringify({ ...baseline, minted: urls }));
  writeFileSync(linkPath, link, { mode: 0o600 });
  const expiresAt = payload.profiles[0].expiresAt;
  if (ttl) await sleep(Date.parse(expiresAt) - Date.now() + 1500);
  return { profile, urls, expiresAt, opened, expired: Boolean(ttl) };
}

const appProbe = `
const store = Array.from(__r.getModules().values())
  .find((m) => m.verboseName?.endsWith('/store/connection.ts'))
  ?.publicModule.exports.useConnectionStore.getState();
const active = store.profiles.find((p) => p.id === store.activeProfileId);
const fleet = store.status === 'connected' ? await store.client.request('fleet.status') : null;
return { status: store.status, principalId: store.principalId, url: active?.url,
  slots: fleet ? (fleet.fleet ?? fleet).slots.map((s) => s.slot).sort() : [] };`;

async function assertPaired() {
  const baseline = JSON.parse(readFileSync(statePath, 'utf8'));
  const { principals, credentials } = identities();
  const principal = principals.find(
    (entry) =>
      entry.subject.displayName === option('service') && !baseline.principals.includes(entry.id),
  );
  const credential = credentials.find(
    (entry) =>
      entry.principalId === principal?.id &&
      entry.origin === 'paired' &&
      !baseline.credentials.includes(entry.id),
  );
  if (!credential) throw new Error(`Gateway has no new paired principal '${option('service')}'.`);
  const gatewaySlots = farmslot('rpc', 'fleet.status')
    .fleet.slots.map((s) => s.slot)
    .sort();
  let app;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    app = JSON.parse(execFileSync(process.execPath, cdp, { encoding: 'utf8', input: appProbe }));
    if (app.status === 'connected' && app.principalId === principal.id) break;
    await sleep(500);
  }
  if (app.principalId !== principal.id) throw new Error(`App is ${app.status}: ${app.principalId}`);
  expectProfile(option('profile'), [app.url]);
  assertInvitedUrl(baseline.minted, app.url);
  if (!gatewaySlots.length || app.slots.join() !== gatewaySlots.join()) {
    throw new Error(`App slots [${app.slots}] differ from gateway slots [${gatewaySlots}].`);
  }
  openCompanionRoute('/fleet');
  return { principalId: principal.id, pairedCredential: true, url: app.url, slots: app.slots };
}

async function reopen() {
  const link = readFileSync(linkPath, 'utf8');
  saveBaseline();
  await relaunchCompanionApp();
  // spawnSync's status keeps the link (in argv) out of any error.
  const { status } = spawnSync('xcrun', ['simctl', 'openurl', simulator, link], {
    stdio: 'ignore',
  });
  if (status !== 0) throw new Error(`Could not reopen the pair link on ${simulator} (${status}).`);
  return { reopened: simulator };
}

function assertRefused() {
  const baseline = JSON.parse(readFileSync(statePath, 'utf8'));
  const added = identities().principals.filter((entry) => !baseline.principals.includes(entry.id));
  if (added.length) throw new Error(`Gateway paired ${added.map((e) => e.id)} from a dead code.`);
  rmSync(linkPath, { force: true });
  return { refused: true };
}

const steps = {
  launch,
  mint,
  'assert-paired': assertPaired,
  reopen,
  'assert-refused': assertRefused,
};
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!simulator) throw new Error('Set IOS_SIMULATOR to the leased simulator.');
  const step = steps[process.argv[2]];
  if (!step || !port) throw new Error(`Usage: pair-deeplink-proof.mjs <step> --port <port>`);
  console.log(JSON.stringify(await step()));
}
