import assert from 'node:assert/strict';
import test from 'node:test';

import type { MachineProviderAccountsSnapshot } from '@farmslot/protocol';

import { subscriptionQuotaView } from './subscription-quota-model';

const NOW = Date.parse('2026-12-19T00:00:00Z');

const antigravity: MachineProviderAccountsSnapshot = {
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
          {
            kind: 'secondary',
            usedPercent: null,
            remainingPercent: 11.7,
            resetsAt: '2026-12-19T23:48:22Z',
            windowMinutes: 10080,
            group: 'Gemini Models',
          },
        ],
      },
    },
  ],
};

test('settings quota view lists every seat and names unreachable hosts', () => {
  const view = subscriptionQuotaView(
    {
      machines: [
        { machine: 'mini', checkedAt: '', reachable: false, runners: [] },
        { machine: 'gohan', checkedAt: '', reachable: false, runners: [] },
        antigravity,
      ],
    },
    NOW,
  );
  assert.deepEqual(
    view.rows.map((row) => [row.machine, row.runner, row.windows[0]?.remaining]),
    [['macwork', 'antigravity', 12]],
  );
  assert.equal(view.footer, 'Unreachable: gohan, mini. Their rows are last known.');
  assert.equal(
    subscriptionQuotaView({ machines: [antigravity] }, NOW).footer,
    'Same data as `farmslot quota`.',
  );
});
