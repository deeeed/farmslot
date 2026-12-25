import assert from 'node:assert/strict';
import test from 'node:test';

import type { ProviderAccountsSnapshot } from './provider-accounts.js';
import {
  fleetDeduplicatedAccounts,
  formatAuthExpiryWarning,
  machineAccountAttention,
} from './provider-quota-view.js';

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
              // Email-only identity alias (no orgId) must still deduplicate with macwork's orgId row.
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

  // Shared account deduplicates macpro + macwork and keeps 5h/7d windows + cooling.
  assert.equal(summary[1]?.email, 'shared@example.com');
  assert.deepEqual(summary[1]?.machines, ['macpro', 'macwork']);
  assert.equal(summary[1]?.cooling, true);
  assert.deepEqual(
    summary[1]?.windows.map((w) => [w.label, w.used]),
    [
      ['5h', 40],
      ['7d', 100],
    ],
  );

  // Attention badges and expiry warnings.
  assert.deepEqual(machineAccountAttention(snapshot.machines[2]!.runners, nowMs), {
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
