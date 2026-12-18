import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { ProviderRunnerUsageMirror } from '@farmslot/protocol';

import { configuredProviderSeats, type ProviderAccountsConfig } from './provider-accounts.js';
import { collectRunnerSeats, markSeatExhausted, preferNativeSeatQuota } from './runner-seats.js';
import { makeVars } from './test-fixtures.js';
import { loadExhaustionLedger } from './usage-exhaustion-ledger.js';

const HOST_CLI = fileURLToPath(
  new URL('../../../../scripts/provider-account-cli.mjs', import.meta.url),
);
const RESET = '2099-01-01T00:00:00.000Z';

/** App-server stand-in: quota depends only on which CODEX_HOME the probe selected. */
const codexFixture = `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('codex-cli 1.0.0'); process.exit(0); }
const used = { work: 100, spare: 10 }[require('node:path').basename(process.env.CODEX_HOME ?? '')] ?? 50;
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') send({ id: m.id, result: {} });
  if (m.method === 'account/read') send({ id: m.id, result: { account: { type: 'chatgpt', email: used + '@example.test' } } });
  if (m.method === 'account/rateLimits/read') send({ id: m.id, result: { rateLimits: {
    primary: { usedPercent: used, windowDurationMins: 300, resetsAt: ${Date.parse(RESET) / 1000} }, secondary: null } } });
});
`;

function farm(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(path.join(tmpdir(), 'runner-seats-'));
  const previous = { home: process.env.FARMSLOT_HOME, codex: process.env.CODEX_HOME };
  const home = path.join(root, 'farm');
  const codexPath = path.join(root, 'codex');
  for (const name of ['farm', 'work', 'spare', 'loose']) mkdirSync(path.join(root, name));
  writeFileSync(codexPath, codexFixture, { mode: 0o700 });
  const config: ProviderAccountsConfig = {
    version: 1,
    accounts: {
      work: { provider: 'codex', authPath: path.join(root, 'work', 'auth.json') },
      loose: { provider: 'codex', authPath: path.join(root, 'loose', 'other.json') },
      other: { provider: 'grok', authPath: path.join(root, 'grok', 'auth.json') },
    },
    nativeProfiles: {
      spare: { runner: 'codex', directory: path.join(root, 'spare'), state: 'active' },
      old: { runner: 'codex', directory: path.join(root, 'old'), state: 'retiring' },
    },
  };
  writeFileSync(path.join(home, 'provider-accounts.json'), JSON.stringify(config));
  process.env.FARMSLOT_HOME = home;
  delete process.env.CODEX_HOME;
  t.after(() => {
    for (const [name, value] of [
      ['FARMSLOT_HOME', previous.home],
      ['CODEX_HOME', previous.codex],
    ] as const)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    rmSync(root, { recursive: true, force: true });
  });
  return { home, config, vars: makeVars({ host: 'localhost', codexPath }) };
}

test('each configured seat reports its own login and quota, never a neighbour credential', async (t) => {
  const { config, vars } = farm(t);
  const seats = await collectRunnerSeats(vars, 'codex', 'work');
  assert.deepEqual(
    seats.map((row) => [
      row.seat?.profile,
      row.seat?.active,
      row.accountEmail,
      row.remainingPercent,
    ]),
    [
      ['ambient', false, '50@example.test', 50],
      ['work', true, '100@example.test', 0],
      ['loose', false, null, null],
      ['spare', false, '10@example.test', 90],
    ],
  );
  assert.match(seats[2]?.error ?? '', /not auth\.json/);
  // Remote hosts list seats through the host CLI; it must agree with the in-process reader.
  const listed = execFileSync(process.execPath, [HOST_CLI, 'list-seats', '--provider', 'codex'], {
    encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(listed).seats, configuredProviderSeats('codex', config));
  assert.deepEqual(await collectRunnerSeats(vars, 'grok', null), []);
});

test('an exhausted seat cools until its live provider reset; a seat with quota left uses fixed cooling', async (t) => {
  const { home, vars } = farm(t);
  await markSeatExhausted({ vars, label: 'work', provider: 'codex' });
  await markSeatExhausted({ vars, label: 'spare', provider: 'codex' });
  const { entries } = loadExhaustionLedger(home);
  assert.equal(entries.work?.expiresAt, RESET);
  assert.equal(entries.work?.expirySource, 'provider');
  assert.equal(entries.spare?.expirySource, 'fixed');
});

test('CodexBar stays the fallback until the active seat has native windows', () => {
  const row = (extra: Partial<ProviderRunnerUsageMirror>): ProviderRunnerUsageMirror => ({
    accountEmail: null,
    remainingPercent: null,
    usedPercent: null,
    resetsAt: null,
    loginMethod: null,
    source: null,
    ...extra,
  });
  const mirror = row({ accountEmail: 'a@example.test', remainingPercent: 80, source: 'codexbar' });
  const windows = [
    {
      kind: 'primary' as const,
      usedPercent: 70,
      remainingPercent: 30,
      resetsAt: RESET,
      windowMinutes: 300,
    },
  ];
  const idle = row({ seat: { profile: 'b', active: false }, windows, remainingPercent: 30 });
  assert.equal(preferNativeSeatQuota(mirror, [idle]), mirror);
  const active = row({ seat: { profile: 'a', active: true }, windows, remainingPercent: 30 });
  const preferred = preferNativeSeatQuota(mirror, [idle, active]);
  assert.equal(preferred?.remainingPercent, 30);
  assert.equal(preferred?.accountEmail, 'a@example.test');
});
