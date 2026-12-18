import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { ProviderRunnerUsageMirror } from '@farmslot/protocol';

import { configuredProviderSeats, type ProviderAccountsConfig } from './provider-accounts.js';
import {
  collectRunnerSeats,
  joinSeatUsage,
  markSeatExhausted,
  type RunnerSeat,
} from './runner-seats.js';
import { makeVars } from './test-fixtures.js';
import { loadExhaustionLedger } from './usage-exhaustion-ledger.js';

const HOST_CLI = fileURLToPath(
  new URL('../../../../scripts/provider-account-cli.mjs', import.meta.url),
);
const RESET = '2099-01-01T00:00:00.000Z';

/** App-server stand-in: login and quota come only from the `auth.json` the probe selected. */
const codexFixture = `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('codex-cli 1.0.0'); process.exit(0); }
const fs = require('node:fs'), path = require('node:path');
const auth = path.join(process.env.CODEX_HOME ?? '/nonexistent', 'auth.json');
const used = fs.existsSync(auth) ? Number(fs.readFileSync(auth, 'utf8')) : 50;
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') send({ id: m.id, result: {} });
  if (m.method === 'account/read') send({ id: m.id, result: { account: { type: 'chatgpt', email: used + '@example.test' } } });
  if (m.method === 'account/rateLimits/read') send({ id: m.id, result: { rateLimits: {
    primary: { usedPercent: used, windowDurationMins: 300, resetsAt: ${Date.parse(RESET) / 1000} }, secondary: null } } });
});
`;

function farm(
  t: { after(fn: () => void): void },
  extra: (root: string) => ProviderAccountsConfig['accounts'] = () => ({}),
) {
  const root = mkdtempSync(path.join(tmpdir(), 'runner-seats-'));
  const previous = { home: process.env.FARMSLOT_HOME, codex: process.env.CODEX_HOME };
  const home = path.join(root, 'farm');
  const codexPath = path.join(root, 'codex');
  for (const name of ['farm', 'work', 'spare', 'loose']) mkdirSync(path.join(root, name));
  writeFileSync(codexPath, codexFixture, { mode: 0o700 });
  for (const [file, used] of [
    ['work/auth.json', 100],
    ['spare/auth.json', 10],
    ['loose/auth.json', 1],
    ['loose/other.json', 100],
  ] as const)
    writeFileSync(path.join(root, file), String(used));
  const config: ProviderAccountsConfig = {
    version: 1,
    accounts: {
      work: { provider: 'codex', authPath: path.join(root, 'work', 'auth.json') },
      loose: { provider: 'codex', authPath: path.join(root, 'loose', 'other.json') },
      missing: { provider: 'codex', authPath: path.join(root, 'loose', 'missing.json') },
      ...extra(root),
      other: { provider: 'grok', authPath: path.join(root, 'grok', 'auth.json') },
    },
    nativeProfiles: {
      spare: { runner: 'codex', directory: path.join(root, 'spare'), state: 'active' },
      work: { runner: 'codex', directory: path.join(root, 'spare'), state: 'active' },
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
  return { home, vars: makeVars({ host: 'localhost', codexPath }) };
}

function hostCli(args: string[]) {
  return JSON.parse(execFileSync(process.execPath, [HOST_CLI, ...args], { encoding: 'utf8' }));
}

test('each seat reports the credential dispatch binds for its label, never a neighbour login', async (t) => {
  const { home, vars } = farm(t);
  const seats = (await collectRunnerSeats(vars, 'codex', 'work')) ?? [];
  assert.deepEqual(
    seats.map(({ row, hostDefault }) => [
      row.seat?.profile,
      row.seat?.active,
      hostDefault,
      row.accountEmail,
      row.remainingPercent,
    ]),
    [
      ['ambient', false, true, '50@example.test', 50],
      ['work', true, false, '100@example.test', 0],
      ['loose', false, false, '100@example.test', 0],
      ['missing', false, false, null, null],
      ['spare', false, false, '10@example.test', 90],
    ],
  );
  assert.match(seats[3]?.row.error ?? '', /credential file not found/);
  // Remote hosts list seats through the host CLI; it must agree with the in-process reader.
  assert.deepEqual(
    hostCli(['list-seats', '--provider', 'codex']).seats,
    configuredProviderSeats('codex', home),
  );
  assert.deepEqual(await collectRunnerSeats(vars, 'grok', null), []);
});

test('an account configured as ambient replaces the implicit host login, also on exhaustion', async (t) => {
  const { home, vars } = farm(t, (root) => ({
    ambient: { provider: 'codex', authPath: path.join(root, 'loose', 'other.json') },
  }));
  const seats = (await collectRunnerSeats(vars, 'codex', null)) ?? [];
  assert.deepEqual(
    seats.filter(({ row }) => row.seat?.active).map(({ row }) => row.accountEmail),
    ['100@example.test'],
  );
  assert.equal(seats.filter(({ row }) => row.seat?.profile === 'ambient').length, 1);
  await markSeatExhausted({ vars, label: 'ambient', provider: 'codex' });
  assert.equal(loadExhaustionLedger(home).entries.ambient?.expiresAt, RESET);
});

test('an exhausted seat cools until its live provider reset; a seat with quota left uses fixed cooling', async (t) => {
  const { home, vars } = farm(t);
  await markSeatExhausted({ vars, label: 'work', provider: 'codex' });
  await markSeatExhausted({ vars, label: 'spare', provider: 'codex' });
  const { entries } = loadExhaustionLedger(home);
  assert.equal(entries.work?.expiresAt, RESET);
  assert.equal(entries.work?.expirySource, 'provider');
  assert.equal(entries.spare?.expirySource, 'fixed');
  // Remote hosts write the same entry through the host CLI.
  const { entry } = hostCli(['mark-exhausted', '--label', 'loose', '--resets-at', RESET]);
  assert.deepEqual([entry.expiresAt, entry.expirySource], [RESET, 'provider']);
});

test('an unreadable seat list is unknown, not an empty one', async (t) => {
  const { home, vars } = farm(t);
  const warn = t.mock.method(console, 'warn', () => {});
  writeFileSync(path.join(home, 'provider-accounts.json'), '{"version":2}');
  assert.equal(await collectRunnerSeats(vars, 'codex', null), undefined);
  assert.equal(warn.mock.callCount(), 1);
});

const NOW = new Date('2026-12-19T00:00:00.000Z');
const row = (extra: Partial<ProviderRunnerUsageMirror>): ProviderRunnerUsageMirror => ({
  accountEmail: null,
  remainingPercent: null,
  usedPercent: null,
  resetsAt: null,
  loginMethod: null,
  source: null,
  ...extra,
});
const quota = (remainingPercent: number, source: string) => ({
  remainingPercent,
  usedPercent: 100 - remainingPercent,
  source,
  windows: [
    {
      kind: 'primary' as const,
      usedPercent: 100 - remainingPercent,
      remainingPercent,
      resetsAt: RESET,
      windowMinutes: 300,
    },
  ],
});
const seat = (
  profile: string,
  active: boolean,
  extra: Partial<ProviderRunnerUsageMirror> = {},
): RunnerSeat => ({
  hostDefault: profile === 'ambient',
  row: row({ seat: { profile, active }, ...extra }),
});
const probe = row({ accountEmail: 'host@example.test', ...quota(73, 'claude-auth') });

test('the host-level probe fills the seat it describes and leaves the others alone', () => {
  const joined = joinSeatUsage(probe, [seat('ambient', true), seat('work', false)], NOW);
  assert.deepEqual(
    joined.seats.map((entry) => [entry.accountEmail, entry.remainingPercent, entry.observedAt]),
    [
      ['host@example.test', 73, NOW.toISOString()],
      [null, null, undefined],
    ],
  );
  assert.equal(joined.usage?.remainingPercent, 73);
  assert.equal(joined.nativeRead, false);
});

test('a probe that matches no seat stays at runner level', () => {
  const joined = joinSeatUsage(
    probe,
    [seat('ambient', true, { accountEmail: 'else@example.test' })],
    NOW,
  );
  assert.equal(joined.usage, probe);
  assert.equal(joined.seats[0]?.windows, undefined);
});

test('the active seat supplies both email and quota, never one of each', () => {
  const work = { accountEmail: 'work@example.test', ...quota(20, 'native-rpc') };
  const joined = joinSeatUsage(probe, [seat('ambient', false), seat('work', true, work)], NOW);
  assert.deepEqual(
    [joined.usage?.accountEmail, joined.usage?.remainingPercent, joined.nativeRead],
    ['work@example.test', 20, true],
  );
  const anonymous = joinSeatUsage(
    probe,
    [seat('ambient', false), seat('work', true, quota(20, 'native-rpc'))],
    NOW,
  );
  assert.equal(anonymous.usage?.accountEmail, null);
});

test('a live native read beats the probe; an old event sample does not', () => {
  const native = joinSeatUsage(probe, [seat('ambient', true, quota(40, 'native-rpc'))], NOW);
  assert.deepEqual([native.usage?.remainingPercent, native.nativeRead], [40, true]);
  const observedAt = '2026-12-18T20:00:00.000Z';
  const event = seat('ambient', true, { ...quota(90, 'native-event'), observedAt });
  const replaced = joinSeatUsage(probe, [event], NOW);
  assert.deepEqual([replaced.usage?.remainingPercent, replaced.nativeRead], [73, false]);
  // Without a live probe the event still shows, with its own age and no fresh-read claim.
  const alone = joinSeatUsage(row({ accountEmail: 'host@example.test' }), [event], NOW);
  assert.deepEqual(
    [alone.usage?.remainingPercent, alone.usage?.observedAt, alone.nativeRead],
    [90, observedAt, false],
  );
});
