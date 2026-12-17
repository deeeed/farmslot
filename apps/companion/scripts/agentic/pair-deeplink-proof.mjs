#!/usr/bin/env node
// pair-deeplink-proof.mjs <step> --port <gateway port>: steps of the pair-via-deeplink recipe.
//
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
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openCompanionRoute, relaunchCompanionApp } from './verify-password-session-proof.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const option = (name) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : undefined;
};
const port = Number(option('port'));
const artifacts = process.env.RECIPE_ARTIFACTS_DIR ?? process.env.FARMSLOT_RECIPE_ARTIFACTS_DIR;
const statePath = join(artifacts ?? tmpdir(), `pair-deeplink-baseline-${port}.json`);
const linkPath = join(tmpdir(), `farmslot-pair-deeplink-${process.getuid?.()}-${port}.link`);
const sleep = (ms) => new Promise((done) => setTimeout(done, Math.max(0, ms)));
const simulator = process.env.IOS_SIMULATOR;
if (!simulator) throw new Error('Set IOS_SIMULATOR to the leased simulator.');

function farmslot(...args) {
  const cli = resolve(scriptDir, '../../../../packages/cli/bin/farmslot.mjs');
  const url = `ws://127.0.0.1:${port}`;
  const argv = [cli, '--json', '--url', url, ...args];
  return JSON.parse(execFileSync(process.execPath, argv, { encoding: 'utf8', timeout: 60_000 }));
}

function identities() {
  const { principals } = farmslot('rpc', 'principal.list');
  return { principals, credentials: farmslot('rpc', 'credential.list').credentials };
}

function saveBaseline() {
  const { principals, credentials } = identities();
  const ids = (entries) => entries.map((entry) => entry.id);
  writeFileSync(
    statePath,
    JSON.stringify({ principals: ids(principals), credentials: ids(credentials) }),
  );
}

const PROFILE_URL = { lan: /^ws:\/\//u, tailscale: /^wss:\/\/[^/:]+\.ts\.net[:/]/u };
function expectProfile(profile, urls) {
  if (!urls.length || !urls.every((url) => PROFILE_URL[profile].test(url)))
    throw new Error(`Expected ${profile} URLs, got ${urls}.`);
}
const LAN_URL = /^ws:\/\/(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./u;

async function mint() {
  saveBaseline();
  const profile = option('profile');
  const args = ['pair', '--new-service', option('service'), '--role', 'admin'];
  args.push('--scheme', process.env.APP_SCHEME ?? 'farmslot-development');
  args.push('--open', `ios-sim:${simulator}`, ...(profile === 'lan' ? ['--plaintext'] : []));
  const ttl = option('ttl');
  const envelope = farmslot(...args, ...(ttl ? ['--ttl', ttl] : []));
  if (envelope.status !== 'ok') throw new Error(`farmslot pair: ${envelope.error.message}`);
  const { link, opened, payload } = envelope.data;
  const urls = payload.profiles.map((entry) => entry.url);
  expectProfile(profile, urls);
  if (profile === 'lan' && !urls.some((url) => LAN_URL.test(url)))
    throw new Error(`The plaintext invitation has no LAN address: ${urls}.`);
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
    app = JSON.parse(
      execFileSync(process.execPath, [join(scriptDir, 'cdp-eval.mjs'), '--stdin'], {
        encoding: 'utf8',
        input: appProbe,
      }),
    );
    if (app.status === 'connected' && app.principalId === principal.id) break;
    await sleep(500);
  }
  if (app.principalId !== principal.id)
    throw new Error(`App is ${app.status} as ${app.principalId}.`);
  expectProfile(option('profile'), [app.url]);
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
  try {
    execFileSync('xcrun', ['simctl', 'openurl', simulator, link], { stdio: 'ignore' });
  } catch {
    throw new Error(`Could not reopen the pair link on ${simulator}.`); // its error repeats the link
  }
  return { reopened: simulator };
}

function assertRefused() {
  const baseline = JSON.parse(readFileSync(statePath, 'utf8'));
  const added = identities().principals.filter((entry) => !baseline.principals.includes(entry.id));
  if (added.length) throw new Error(`Gateway paired ${added.map((e) => e.id)} from a dead code.`);
  rmSync(linkPath, { force: true });
  return { refused: true };
}

const steps = { mint, 'assert-paired': assertPaired, reopen, 'assert-refused': assertRefused };
const step = steps[process.argv[2]];
if (!step || !port)
  throw new Error(`Usage: pair-deeplink-proof.mjs <${Object.keys(steps)}> --port <port>`);
console.log(JSON.stringify(await step()));
