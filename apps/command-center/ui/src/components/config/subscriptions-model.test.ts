import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  type AnalyticsAccountCost,
  emptyUsageTotals,
  type ProviderAccountsSnapshot,
} from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';

import { renderQuotaMeter } from './quota-meter.js';
import { accountUsageTotals, subscriptionsView, unattributedUsage } from './subscriptions-model.js';

const NOW = Date.parse('2026-12-19T12:00:00Z');
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

const login = (runner: string, email: string, used: number) => ({
  runner,
  status: 'ambient' as const,
  activeLabel: 'ambient',
  usage: {
    accountEmail: email,
    remainingPercent: null,
    usedPercent: null,
    resetsAt: null,
    loginMethod: null,
    source: 'native-rpc' as const,
    observedAt: at(-1),
    windows: [
      {
        kind: 'primary' as const,
        usedPercent: used,
        remainingPercent: 100 - used,
        resetsAt: at(40),
        windowMinutes: 300,
      },
    ],
  },
});

const snapshot: Pick<ProviderAccountsSnapshot, 'machines'> = {
  machines: [
    {
      machine: 'mini',
      checkedAt: at(-1),
      runners: [login('claude', 'ann@example.test', 10), login('codex', 'ann@example.test', 100)],
    },
    { machine: 'studio', checkedAt: at(-1), runners: [login('claude', 'bob@example.test', 20)] },
  ],
};

test('providers with an account needing action come first', () => {
  const view = subscriptionsView(snapshot, { provider: '', machine: '' }, NOW);
  assert.deepEqual(
    view.groups.map(({ provider, accounts }) => [provider, accounts.length]),
    [
      ['codex', 1],
      ['claude', 2],
    ],
  );
  assert.equal(view.groups[0]?.capacity, 'None of one Codex account available, next refill in 40m');
});

test('filters narrow the rows but not the pool the capacity describes', () => {
  const view = subscriptionsView(snapshot, { provider: 'claude', machine: 'studio' }, NOW);
  assert.deepEqual(
    view.groups.map(({ accounts }) => accounts.map(({ email }) => email)),
    [['bob@example.test']],
  );
  assert.equal(view.groups[0]?.capacity, 'Two of two Claude accounts available');
  assert.deepEqual(view.machines, ['mini', 'studio']);
});

test('an installed runner nobody signed in to is not an account', () => {
  const idle = login('codex', '', 0);
  const machines = [
    { machine: 'idle', checkedAt: at(-1), runners: [{ ...idle, usage: null }] },
    {
      machine: 'unread',
      checkedAt: at(-1),
      runners: [
        { ...idle, usage: { ...idle.usage, accountEmail: 'ann@example.test', windows: [] } },
      ],
    },
  ];
  const view = subscriptionsView({ machines }, { provider: '', machine: '' }, NOW);
  assert.deepEqual(view.machines, ['unread']);
  assert.equal(view.groups[0]?.capacity, 'None of one Codex account available');
});

test('usage adds up over the references of one account', () => {
  const row = (accountRef: string | null, valueUsd: number): AnalyticsAccountCost => ({
    accountRef,
    ...emptyUsageTotals(),
    valueUsd,
  });
  const cost = { byAccount: [row('org', 3), row('email', 2), row(null, 7)] };
  assert.equal(accountUsageTotals(cost, ['org', 'email'])?.valueUsd, 5);
  assert.equal(accountUsageTotals(cost, ['other']), undefined);
  assert.equal(unattributedUsage(cost)?.valueUsd, 7);
  // The rows themselves are shared cache data and stay as they were.
  assert.equal(cost.byAccount[0]?.valueUsd, 3);
});

test('the meter marks even pace and flags only a real gap', () => {
  const window = (used: number) => ({
    kind: 'primary' as const,
    label: '5h',
    group: null,
    used,
    remaining: 100 - used,
    resetIn: '2h 30m',
    resetsAt: at(150),
    windowMinutes: 300,
    observedAt: at(-1),
  });
  const ahead = litText(renderQuotaMeter(window(70), NOW));
  assert.match(ahead, /quota-pace-marker/);
  assert.match(ahead, /left:50%/);
  assert.match(ahead, /20 pts ahead of pace/);
  assert.doesNotMatch(litText(renderQuotaMeter(window(53), NOW)), /quota-pace-gap/);
});

test('results from before accounts were recorded name no account usage', () => {
  assert.equal(accountUsageTotals({}, ['acct_0123456789abcdef01234567']), undefined);
  assert.equal(unattributedUsage({}), undefined);
});
