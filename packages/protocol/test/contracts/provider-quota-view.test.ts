import assert from 'node:assert/strict';
import test from 'node:test';

import {
  type ProviderAccountsSnapshot,
  providerAccountsStoredData,
  type ProviderRunnerAccountStatus,
} from '../../src/contracts/provider-accounts.js';
import { fleetDeduplicatedAccounts } from '../../src/contracts/provider-fleet-accounts.js';
import {
  formatAuthExpiryWarning,
  formatResetCountdown,
  machineAccountAttention,
  providerQuotaRows,
  quotaWindowTitle,
  runnerQuotaRows,
  seatQuotaRows,
  tightestQuotaWindow,
  windowLabel,
} from '../../src/contracts/provider-quota-view.js';

const NOW = Date.parse('2026-12-19T00:00:00Z');

test('reset countdown is compact, live against now, and absent without a reset', () => {
  assert.equal(formatResetCountdown('2026-12-21T04:30:00Z', NOW), '2d 4h');
  assert.equal(formatResetCountdown('2026-12-19T03:12:00Z', NOW), '3h 12m');
  assert.equal(formatResetCountdown('2026-12-19T00:12:30Z', NOW), '12m');
  assert.equal(formatResetCountdown('2026-12-19T00:00:20Z', NOW), '<1m');
  assert.equal(formatResetCountdown('2026-12-18T23:00:00Z', NOW), 'now');
  assert.equal(formatResetCountdown(null, NOW), null);
  assert.equal(windowLabel({ kind: 'primary', windowMinutes: 300 }), '5h');
  assert.equal(windowLabel({ kind: 'secondary', windowMinutes: 10080 }), '7d');
  assert.equal(windowLabel({ kind: 'primary', windowMinutes: 15 }), '15m');
  assert.equal(windowLabel({ kind: 'secondary', windowMinutes: null }), 'secondary');
});

test('one row per seat with active/cooling state from the host ledger', () => {
  const window = (kind: 'primary' | 'secondary', remainingPercent: number, resetsAt: string) => ({
    kind,
    usedPercent: 100 - remainingPercent,
    remainingPercent,
    resetsAt,
    windowMinutes: kind === 'primary' ? 300 : 10080,
  });
  const seat = (profile: string, active: boolean, windows: ReturnType<typeof window>[]) => ({
    accountEmail: null,
    remainingPercent: windows[0]?.remainingPercent ?? null,
    usedPercent: null,
    resetsAt: null,
    loginMethod: null,
    source: 'native-rpc',
    windows,
    seat: { profile, active },
  });
  const rows = seatQuotaRows(
    {
      seats: [
        seat('ambient', true, [
          window('primary', 61.6, '2026-12-19T03:12:00Z'),
          window('secondary', 27, '2026-12-21T22:28:31Z'),
        ]),
        seat('work', false, [window('primary', 0, '2026-12-19T04:00:00Z')]),
        seat('spare', false, []),
        { ...seat('expired', false, []), error: 'signed-out' },
      ],
      cooling: [
        { label: 'work', tier: 'session', expiresAt: '2026-12-19T04:00:00Z' },
        { label: 'expired', tier: 'session', expiresAt: '2026-12-18T00:00:00Z' },
      ],
    },
    NOW,
  );
  assert.deepEqual(
    rows.map((row) => [row.profile, row.state, row.coolingFor]),
    [
      ['ambient', 'active', null],
      ['work', 'cooling', '4h'],
      ['spare', 'idle', null],
      ['expired', 'idle', null],
    ],
  );
  assert.deepEqual(rows[0]?.windows, [
    {
      kind: 'primary',
      label: '5h',
      group: null,
      used: 38,
      remaining: 62,
      resetIn: '3h 12m',
      resetsAt: '2026-12-19T03:12:00Z',
      windowMinutes: 300,
      observedAt: null,
    },
    {
      kind: 'secondary',
      label: '7d',
      group: null,
      used: 73,
      remaining: 27,
      resetIn: '2d 22h',
      resetsAt: '2026-12-21T22:28:31Z',
      windowMinutes: 10080,
      observedAt: null,
    },
  ]);
  assert.equal(rows[3]?.error, 'signed-out');
  const [reset] = seatQuotaRows(
    { seats: [seat('old', false, [window('primary', 0, '2026-12-18T23:00:00Z')])] },
    NOW,
  );
  assert.deepEqual(reset?.windows, [
    {
      kind: 'primary',
      label: '5h',
      group: null,
      used: null,
      remaining: null,
      resetIn: 'now',
      resetsAt: '2026-12-18T23:00:00Z',
      windowMinutes: 300,
      observedAt: null,
    },
  ]);
  assert.deepEqual(seatQuotaRows({}, NOW), []);
});

test('the host-level quota keeps its own row until a seat row shows it', () => {
  const usage = {
    accountEmail: 'host@example.test',
    remainingPercent: 73,
    usedPercent: 27,
    resetsAt: null,
    loginMethod: null,
    source: 'codexbar',
  };
  const windows = [
    {
      kind: 'primary' as const,
      usedPercent: 27,
      remainingPercent: 73,
      resetsAt: null,
      windowMinutes: 300,
    },
  ];
  const seat = { ...usage, accountEmail: null, seat: { profile: 'ambient', active: true } };
  const claude = (runner: Partial<ProviderRunnerAccountStatus>) =>
    runnerQuotaRows({ runner: 'claude', status: 'ambient', activeLabel: null, ...runner }, NOW).map(
      (row) => [row.profile, row.state, row.email, row.windows.map((w) => w.remaining)],
    );
  // No seats: the host login carries the probe's single percentage.
  assert.deepEqual(claude({ usage }), [['ambient', 'active', 'host@example.test', [73]]]);
  // A seat without windows does not hide the host probe's quota for another account.
  assert.deepEqual(claude({ usage, seats: [seat] }), [
    ['ambient', 'active', null, []],
    ['host', 'idle', 'host@example.test', [73]],
  ]);
  assert.deepEqual(claude({ usage, seats: [{ ...seat, windows }] }), [
    ['ambient', 'active', null, [73]],
  ]);
  const idle = { ...seat, windows, seat: { profile: 'work', active: false } };
  assert.equal(
    claude({ usage, seats: [{ ...idle, accountEmail: 'work@example.test' }] }).length,
    2,
  );
  assert.equal(claude({ usage, seats: [{ ...idle, accountEmail: usage.accountEmail }] }).length, 1);
  assert.deepEqual(claude({ status: 'unsupported', usage: null }), []);

  const aged = (observedAt: string) =>
    seatQuotaRows({ seats: [{ ...seat, windows, observedAt }] }, NOW)[0]?.sampleAge;
  assert.equal(aged('2026-12-18T21:00:00Z'), '3h');
  assert.equal(aged('2026-12-18T23:55:00Z'), null);
});

test('fleet rows cover host-level pooled windows, seats, and skip runners without an account', () => {
  const pool = (group: string, kind: 'primary' | 'secondary', remainingPercent: number) => ({
    kind,
    usedPercent: null,
    remainingPercent,
    resetsAt: kind === 'secondary' ? '2026-12-19T23:48:22Z' : null,
    windowMinutes: kind === 'primary' ? 300 : 10080,
    group,
  });
  const snapshot: ProviderAccountsSnapshot = {
    checkedAt: '2026-12-19T00:00:00Z',
    machines: [
      {
        machine: 'macwork',
        checkedAt: '2026-12-19T00:00:00Z',
        runners: [
          {
            runner: 'antigravity',
            status: 'ambient',
            activeLabel: 'ambient',
            usage: {
              accountEmail: null,
              remainingPercent: 11.7,
              usedPercent: null,
              resetsAt: null,
              loginMethod: 'agy 1.6.1',
              source: 'antigravity-auth',
              windows: [
                pool('Gemini Models', 'secondary', 11.7),
                pool('Gemini Models', 'primary', 85),
                pool('Claude and GPT models', 'secondary', 100),
                pool('Claude and GPT models', 'primary', 100),
              ],
            },
          },
          { runner: 'pi', status: 'unsupported', activeLabel: null, usage: null },
          {
            runner: 'grok',
            status: 'ambient',
            activeLabel: 'ambient',
            usage: {
              accountEmail: 'op@example.test',
              remainingPercent: 40,
              usedPercent: 60,
              resetsAt: null,
              loginMethod: null,
              source: 'codexbar',
            },
          },
        ],
      },
      {
        machine: 'macpro',
        checkedAt: '2026-12-19T00:00:00Z',
        runners: [{ runner: 'claude', status: 'ambient', activeLabel: 'ambient', usage: null }],
      },
    ],
  };
  // Pool names survive the persisted-cache projection.
  const rows = providerQuotaRows(providerAccountsStoredData(snapshot), NOW);
  assert.deepEqual(
    rows.map((row) => [row.machine, row.runner, row.windows.map(quotaWindowTitle)]),
    [
      ['macpro', 'claude', []],
      [
        'macwork',
        'antigravity',
        [
          'Gemini Models 7d',
          'Gemini Models 5h',
          'Claude and GPT models 7d',
          'Claude and GPT models 5h',
        ],
      ],
      ['macwork', 'grok', ['primary']],
    ],
  );
  const gemini = rows[1]?.windows ?? [];
  assert.equal(gemini[0]?.remaining, 12);
  assert.equal(gemini[0]?.resetIn, '23h 48m');
  assert.equal(tightestQuotaWindow(gemini)?.group, 'Gemini Models');
  assert.equal(tightestQuotaWindow([]), null);
  assert.equal(rows[2]?.email, 'op@example.test');
});

test('fleetDeduplicatedAccounts collapses shared seats across machines and surfaces worst auth health', () => {
  const nowMs = Date.parse('2026-12-25T12:00:00.000Z');
  const snapshot: ProviderAccountsSnapshot = {
    checkedAt: '2026-12-25T12:00:00.000Z',
    machines: [
      {
        machine: 'macwork',
        checkedAt: '2026-12-25T12:00:00.000Z',
        runners: [
          {
            runner: 'claude',
            status: 'ambient',
            activeLabel: 'ambient',
            cooling: [{ label: 'ambient', tier: 'session', expiresAt: '2026-12-26T15:00:00.000Z' }],
            usage: {
              accountEmail: 'shared@example.com',
              accountIdentity: 'claude:org-shared',
              loginExpiresAt: '2027-01-16T14:55:49.913Z',
              authHealth: 'ok',
              remainingPercent: 0,
              usedPercent: 100,
              resetsAt: '2026-12-26T15:00:00.000Z',
              loginMethod: 'max · claude.ai',
              source: 'native-rpc',
              windows: [
                {
                  kind: 'primary',
                  usedPercent: 40,
                  remainingPercent: 60,
                  resetsAt: '2026-12-25T16:00:00.000Z',
                  windowMinutes: 300,
                },
                {
                  kind: 'secondary',
                  usedPercent: 100,
                  remainingPercent: 0,
                  resetsAt: '2026-12-26T15:00:00.000Z',
                  windowMinutes: 10080,
                },
              ],
            },
          },
        ],
      },
      {
        machine: 'macpro',
        checkedAt: '2026-12-25T12:00:00.000Z',
        runners: [
          {
            runner: 'claude',
            status: 'ambient',
            activeLabel: 'ambient',
            usage: {
              // Email-keyed alias with populated accountEmail deduplicates into org-keyed row.
              accountEmail: 'shared@example.com',
              accountIdentity: 'claude:shared@example.com',
              loginExpiresAt: '2027-01-16T14:55:49.913Z',
              authHealth: 'ok',
              remainingPercent: 50,
              usedPercent: 50,
              resetsAt: null,
              loginMethod: 'max · claude.ai',
              source: 'claude-auth',
            },
          },
        ],
      },
      {
        machine: 'macpro-null',
        checkedAt: '2026-12-25T12:00:00.000Z',
        runners: [
          {
            runner: 'claude',
            status: 'ambient',
            activeLabel: 'ambient',
            usage: {
              // Email-keyed alias with null accountEmail also deduplicates unambiguously.
              accountEmail: null,
              accountIdentity: 'claude:shared@example.com',
              loginExpiresAt: '2027-01-16T14:55:49.913Z',
              authHealth: 'ok',
              remainingPercent: 50,
              usedPercent: 50,
              resetsAt: null,
              loginMethod: 'max · claude.ai',
              source: 'claude-auth',
            },
          },
        ],
      },
      {
        machine: 'mini',
        checkedAt: '2026-12-25T12:00:00.000Z',
        runners: [
          {
            runner: 'claude',
            status: 'ambient',
            activeLabel: 'ambient',
            usage: {
              accountEmail: 'second@example.com',
              accountIdentity: 'claude:org-second',
              loginExpiresAt: '2026-12-25T10:00:00.000Z',
              authHealth: 'expired',
              remainingPercent: null,
              usedPercent: null,
              resetsAt: null,
              loginMethod: 'max · claude.ai',
              source: 'claude-auth',
            },
          },
        ],
      },
    ],
  };

  const summary = fleetDeduplicatedAccounts(snapshot, nowMs);
  assert.equal(summary.length, 2);
  // Expired account sorts first.
  assert.equal(summary[0]?.email, 'second@example.com');
  assert.equal(summary[0]?.authHealth, 'expired');
  assert.deepEqual(summary[0]?.machines, ['mini']);

  // Shared account deduplicates macpro + macpro-null + macwork and keeps 5h/7d windows + cooling.
  assert.equal(summary[1]?.email, 'shared@example.com');
  assert.deepEqual(summary[1]?.machines, ['macpro', 'macpro-null', 'macwork']);
  assert.equal(summary[1]?.cooling, true);
  assert.deepEqual(
    summary[1]?.windows.map((w) => [w.label, w.used]),
    [
      ['5h', 40],
      ['7d', 100],
    ],
  );

  // Attention badges and expiry warnings.
  assert.deepEqual(machineAccountAttention(snapshot.machines[3]!.runners, nowMs), {
    tone: 'fail',
    badge: 'auth expired',
  });
  assert.deepEqual(machineAccountAttention(snapshot.machines[0]!.runners, nowMs), {
    tone: 'fail',
    badge: '7d 100%',
  });
  assert.deepEqual(formatAuthExpiryWarning('expiring_soon', '2026-12-25T20:00:00.000Z', nowMs), {
    tone: 'warn',
    label: 'expires in 8h',
  });

  // Two distinct explicit org IDs sharing one email stay separate and never collapse.
  const multiOrg = fleetDeduplicatedAccounts(
    {
      machines: [
        {
          machine: 'a',
          checkedAt: '2026-12-25T12:00:00.000Z',
          runners: [
            {
              runner: 'claude',
              status: 'ambient',
              activeLabel: 'ambient',
              usage: {
                accountEmail: 'same@example.com',
                accountIdentity: 'claude:org-alpha',
                remainingPercent: 80,
                usedPercent: 20,
                resetsAt: null,
                loginMethod: 'max',
                source: 'claude-auth',
              },
            },
          ],
        },
        {
          machine: 'b',
          checkedAt: '2026-12-25T12:00:00.000Z',
          runners: [
            {
              runner: 'claude',
              status: 'ambient',
              activeLabel: 'ambient',
              usage: {
                accountEmail: 'same@example.com',
                accountIdentity: 'claude:org-beta',
                remainingPercent: 0,
                usedPercent: 100,
                resetsAt: '2026-12-26T15:00:00.000Z',
                loginMethod: 'max',
                source: 'claude-auth',
              },
            },
          ],
        },
      ],
    },
    nowMs,
  );
  assert.deepEqual(multiOrg.map((entry) => entry.key).sort(), [
    'claude:org-alpha',
    'claude:org-beta',
  ]);
});
