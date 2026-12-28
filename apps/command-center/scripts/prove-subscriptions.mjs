// Settings → Subscriptions end to end: a private gateway, this machine and two nodes, each with its
// own scripted `agy` login, and real clicks and keys at 1440x900 and 390x844. Two machines share
// one account, the third cannot name its account; one Antigravity pool of the shared one is spent.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-subscriptions.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { keyboard, META } from './lib/proof-keyboard.mjs';
import {
  base,
  env,
  log,
  open,
  resize,
  runProof,
  source,
  temporary,
  until,
  url,
} from './lib/sessions-proof-stack.mjs';

const EMAIL = 'ann.proof@example.test';
const MASKED = 'a•••@e•••.test';
const LOCAL = hostname();
const GEMINI = 'Gemini Models';
const at = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString();
const bucket = (window, used, resets) => ({
  id: window,
  window,
  remaining_fraction: 1 - used / 100,
  reset_time: at(resets),
});
const USAGE = {
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        { name: GEMINI, buckets: [bucket('5h', 100, 41), bucket('weekly', 64, 4320)] },
        {
          name: 'Claude and GPT models',
          buckets: [bucket('5h', 70, 200), bucket('weekly', 20, 4320)],
        },
      ],
    },
  },
};
const AGY = `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.6.1'); process.exit(0); }
if (args[0] === 'usage') { console.log(${JSON.stringify(JSON.stringify(USAGE))}); process.exit(0); }
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  const result = m.method === 'initialize' ? { protocolVersion: 1 } : { sessions: [] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
});
`;

/** A home whose only agent is the scripted \`agy\`, with a token file when the login has a name. */
function login(name, email) {
  const home = path.join(temporary, `home-${name}`);
  const bin = path.join(home, '.local/bin');
  const store = path.join(home, '.gemini/antigravity-cli');
  for (const dir of [bin, store]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(bin, 'agy'), AGY);
  chmodSync(path.join(bin, 'agy'), 0o755);
  const token = path.join(store, 'antigravity-oauth-token');
  if (email) writeFileSync(token, JSON.stringify({ id_token_email: email }), { mode: 0o600 });
  // No other agent of this machine may be found, or asked about its login.
  const PATH = [bin, path.dirname(process.execPath), '/opt/homebrew/bin', '/usr/bin', '/bin'];
  return { token, env: { HOME: home, PATH: [...PATH, '/usr/sbin', '/sbin'].join(':') } };
}

const local = login('local', EMAIL);
const remotes = { studio: login('studio', EMAIL), attic: login('attic', null) };
Object.assign(env, local.env, {
  FARMSLOT_ANALYTICS_DIR: path.join(temporary, 'analytics'),
  SUBSCRIPTIONS_PROOF_IDENTITY: `antigravity:${EMAIL}`,
});
for (const machine of Object.keys(remotes)) {
  const repo = path.join(temporary, `slot-${machine}`);
  mkdirSync(repo);
  const slot = { id: `${machine}-1`, enabled: true, mode: 'manual', session: `${machine}-1`, repo };
  writeFileSync(
    path.join(temporary, 'pool', `${machine}.json`),
    JSON.stringify({ machine, host: `${machine}.invalid`, slots: [slot] }),
  );
}

/** A node daemon for each other machine, registered with its own credential of this gateway. */
async function startNodes(call, started) {
  for (const [machine, remote] of Object.entries(remotes)) {
    const { principal } = await call('principal.create', {
      subject: {
        type: 'node',
        displayName: `node-${machine}`,
        machine,
        nativeOwnerPrincipalId: 'test-automation',
      },
      roles: [],
    });
    const { secret } = await call('credential.issue', {
      principalId: principal.id,
      displayName: machine,
    });
    const child = spawn(process.execPath, ['--import', 'tsx', 'services/node/src/index.ts'], {
      cwd: source,
      stdio: 'ignore',
      env: {
        ...base,
        ...remote.env,
        FARMSLOT_HOME: path.join(temporary, `node-${machine}`),
        FARMSLOT_POOL_DIR: path.join(temporary, 'pool'),
        // Under the first node's folder, which the stack also stops by path.
        FARMSLOT_NATIVE_STATE_DIR: path.join(temporary, 'node-native', machine),
        FARMSLOT_NODE_TOKEN: secret,
        FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'test-automation',
        SCREEN_CONTROL_SOCKET: path.join(temporary, `${machine}.sock`),
        GATEWAY_URL: url,
        MACHINE_NAME: machine,
        TSX_TSCONFIG_PATH: path.join(source, 'services/node/tsconfig.json'),
      },
    });
    started.push(child);
  }
  await until(async () => (await call('nodes.list', {})).nodes.length === 3, 'three nodes');
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  await Promise.race([exited, delay(5_000)]);
  if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
}

const STATE = `const rows=ids('subscription-account');
  const inside=(e,n)=>[...e.querySelectorAll('[data-testid="'+n+'"]')];
  return {rows:rows.map(e=>({name:text(inside(e,'subscription-email')[0]),
      machines:text(inside(e,'subscription-machines')[0]).replace(/^on /,''),
      cooling:inside(e,'subscription-cooling').filter(b=>!b.closest('.detail')).map(text),
      pace:inside(e,'quota-pace-marker').length,gaps:inside(e,'quota-pace-gap').map(text),
      seats:inside(e,'subscription-seat').map(s=>s.dataset.machine),
      usage:text(inside(e,'subscription-usage')[0])})),
    capacity:ids('subscription-capacity').map(text),
    unattributed:text(id('subscription-unattributed')),
    links:all.filter(e=>shown(e)&&/-subscriptions-link$/.test(e.dataset?.testid??'')).map(e=>e.getAttribute('href')),
    quotaRows:ids('seat-quota-row').length+ids('setup-quota-windows').length,
    meters:all.filter(e=>shown(e)&&e.classList?.contains('qm')).length,
    shortcut:text(id('shortcut-keys-global.subscriptions')),
    body:all.filter(e=>!e.children.length&&!['STYLE','SCRIPT'].includes(e.tagName)).map(e=>e.textContent+' '+[...e.attributes].map(a=>a.value).join(' ')).join(' ')};`;

const testid = (name) => `id(${JSON.stringify(name)})`;
const chip = (group, value) =>
  `${testid(`subscriptions-${group}`)}?.querySelector('[data-value=${JSON.stringify(value)}]')`;
const EXPAND = `ids('subscription-expand')[0]`;

/** What a page shows and links to without anyone asking for emails. */
function assertMasked(state, label) {
  const { body, ...shown } = state;
  assert.ok(!`${body}${JSON.stringify(shown)}`.includes('ann.proof'), `${label} masks the email`);
}

/** API-equivalent value of the account in the raw files, for one window. */
function directSum({ analytics, ref }, days) {
  const since = Date.now() - days * 86_400_000;
  return readdirSync(analytics)
    .filter((name) => name.endsWith('.ndjson'))
    .flatMap((name) => readFileSync(path.join(analytics, name), 'utf8').trim().split('\n'))
    .map((line) => JSON.parse(line))
    .filter(({ ts }) => Date.parse(ts) >= since)
    .flatMap(({ usage }) => usage.slices)
    .filter(({ accountRef }) => accountRef === ref)
    .reduce((sum, { valueUsd }) => sum + valueUsd, 0);
}

async function subscriptionsTab(ctx, size, checked) {
  const { page, drive, runs } = ctx;
  await open(ctx, '#config/subscriptions');
  const first = await drive.reach(
    (s) => s.rows.length === 2 && /\$/.test(s.unattributed),
    'two accounts over three machines',
    90_000,
  );
  const shared = first.rows.find(({ name }) => name === MASKED);
  const nameless = first.rows.find(({ name }) => name === 'Account not identified');
  assert.equal(shared?.machines, [LOCAL, 'studio'].sort().join(', '));
  assert.equal(nameless?.machines, 'attic', 'the same percentages merge nothing');
  assert.deepEqual(
    shared.cooling.map((label) => label.replace(/ \d+m$/, '')),
    [`${GEMINI} cooling`],
  );
  assert.equal(shared.pace, 4, 'every window has its pace marker');
  assert.ok(shared.gaps.some((gap) => /pts ahead of pace/.test(gap)));
  assert.deepEqual(first.capacity, ['Two of two Antigravity accounts available']);
  assertMasked(first, 'the tab');
  await drive.shot(`subscriptions-${size}`);

  await drive.click(EXPAND);
  const open7 = await drive.reach((s) => s.rows[0].seats.length > 0, 'a row expands');
  const named = open7.rows.find(({ name }) => name === MASKED) ?? open7.rows[0];
  assert.match(open7.hash, new RegExp(`account=acct_[a-f0-9]{24}`));
  assertMasked(open7, 'an expanded row and its link');
  await drive.click(EXPAND);
  await drive.reach((s) => !s.hash.includes('account='), 'and closes');

  // The link alone restores the row, and a range changes what it sums.
  for (const [range, days] of [
    ['7d', 7],
    ['90d', 90],
  ]) {
    await open(ctx, `#config/subscriptions?account=${runs.ref}`);
    await drive.click(chip('range', range === '7d' ? '30d' : range));
    if (range === '7d') await drive.click(chip('range', '7d'));
    const expected = `$${directSum(runs, days).toFixed(2)}`;
    const seen = await drive.reach(
      (s) => s.rows.some((row) => row.usage.includes(expected)),
      `${range} usage is ${expected}, as in the files`,
    );
    const row = seen.rows.find(({ usage }) => usage);
    assert.deepEqual(row.seats, [LOCAL, 'studio'].sort());
    assert.match(row.usage, /API-equivalent value/);
    assert.match(row.usage, /Cache hit rate 80%/);
    assert.match(row.usage, /Farmslot work only/);
    assert.match(seen.unattributed, /Unattributed/);
    checked.push(`${range} ${expected}`);
  }
  assert.ok(named);
  await drive.shot(`subscriptions-expanded-${size}`);

  await drive.click(testid('subscriptions-reveal'));
  await drive.reach((s) => s.rows.some(({ name }) => name === EMAIL), 'emails show on request');
  assert.ok(!(await page.evaluate('location.href')).includes('ann'), 'and never in the address');
  await open(ctx, '#config/subscriptions?account=' + encodeURIComponent(EMAIL));
  const again = await drive.reach((s) => s.rows.length === 2, 'a new visit');
  assert.ok(again.rows.every(({ name, seats }) => name !== EMAIL && !seats.length));
}

async function machinePages(ctx, size) {
  const { drive } = ctx;
  await open(ctx, `#config/pool/studio`);
  const pool = await drive.reach((s) => s.links.length === 1 && s.quotaRows > 0, 'machine page');
  assert.equal(pool.links[0], '#config/subscriptions?machine=studio');
  assert.equal(pool.meters, 1, 'one seat shows only its worst window');
  assertMasked(pool, 'the machine page');
  await drive.click(testid('config-subscriptions-link'));
  const filtered = await drive.reach((s) => s.rows.length === 1, 'the link opens its accounts');
  assert.match(filtered.hash, /machine=studio/);
  await open(ctx, '#fleet');
  await drive.click(
    `all.find(e=>e.tagName==='MACHINE-GROUP'&&e.machine==='studio')?.shadowRoot.querySelector('[data-testid="machine-accounts-btn"]')`,
  );
  const modal = await drive.reach((s) => s.links.length === 1 && s.quotaRows > 0, 'node setup');
  assert.equal(modal.meters, 1);
  assertMasked(modal, 'node setup and the fleet map');
  await drive.shot(`node-setup-${size}`);
}

async function shortcut(ctx) {
  const { page, drive } = ctx;
  await open(ctx, '#runs');
  const from = await page.evaluate('location.hash');
  const { press } = keyboard(page);
  await press('u', META);
  await drive.reach(
    (s) => s.hash.startsWith('#config/subscriptions') && s.rows.length,
    'Mod+U opens',
  );
  await press('u', META);
  await drive.reach((s) => s.hash === from, 'Mod+U goes back');
  await open(ctx, '#config/shortcuts');
  await drive.click(testid('shortcut-record-global.subscriptions'));
  await press('y', META);
  await drive.reach((s) => /Y/.test(s.shortcut), 'the operator rebinds it');
  await open(ctx, '#runs');
  await press('u', META);
  await delay(500);
  assert.equal(await page.evaluate('location.hash'), from, 'the old key does nothing');
  await press('y', META);
  await drive.reach((s) => s.hash.startsWith('#config/subscriptions'), 'the new key opens it');
  await open(ctx, '#config/shortcuts');
  await drive.click(testid('shortcut-reset-global.subscriptions'));
  await drive.reach((s) => /U/.test(s.shortcut), 'and resets it');
}

async function prove(ctx) {
  const { page, drive, call } = ctx;
  // Filled as each one starts, so a startup that fails halfway stops them too.
  const nodes = [];
  const checked = [];
  try {
    await startNodes(call, nodes);
    const refs = async () => {
      const { machines } = await call('providerAccounts.snapshot', {
        machines: [LOCAL, 'studio', 'attic'],
        forceRefresh: true,
      });
      return machines.map(({ machine, runners }) => {
        const { status, error, usage } = runners.find((r) => r.runner === 'antigravity') ?? {};
        return { machine, status, error, windows: usage?.windows?.length, reason: usage?.error };
      });
    };
    let seen;
    await until(
      async () => (seen = await refs()).every(({ windows }) => windows === 4),
      'all three machines report quota',
      45_000,
    ).catch((error) => {
      throw new Error(`${error.message}: ${JSON.stringify(seen)}`);
    });
    log('three machines report');
    for (const [width, height] of [
      [1440, 900],
      [390, 844],
    ]) {
      await resize(page, width, height, width < 720);
      const size = `${width}x${height}`;
      await subscriptionsTab(ctx, size, checked);
      await machinePages(ctx, size);
      await shortcut(ctx);
      log('checked', size);
    }
    // Without its token file a machine keeps its row, under no name.
    rmSync(remotes.studio.token);
    await open(ctx, '#config/subscriptions');
    await drive.click(testid('subscriptions-refresh'));
    const split = await drive.reach((s) => s.rows.length === 3, 'the machines come apart', 60_000);
    assert.deepEqual(split.rows.map(({ name }) => name).sort(), [
      'Account not identified',
      'Account not identified',
      MASKED,
    ]);
    await drive.shot('subscriptions-token-removed-390x844');
    return { checked, split: split.rows.map(({ name, machines }) => [name, machines]) };
  } finally {
    await Promise.all(nodes.map(stop));
  }
}

await runProof('apps/command-center/scripts/subscriptions-proof-seed.mts', STATE, prove);
