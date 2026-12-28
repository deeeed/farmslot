// Zero-mock test, in its own process because the reference key is read once.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import type { LiveSessionUsage, ProviderRunnerAccountStatus } from '@farmslot/protocol';

import { isolatedTestPath } from '../core/isolated-test-path.js';
import { accountRefFor, withAccountRefs } from '../runners/account-refs.js';
import { recordMachineSeatIdentities } from '../runners/seat-identity-cache.js';

import { noteNativeAccountUsage } from './account-attribution.js';

test('a damaged reference key costs the name, not the usage or the switch around it', async () => {
  const home = isolatedTestPath('farmslot-test-account-ref');
  mkdirSync(home, { recursive: true });
  writeFileSync(path.join(home, 'account-ref.key'), 'damaged');
  const usage = { remainingPercent: null, usedPercent: null, resetsAt: null, loginMethod: null };
  const row: ProviderRunnerAccountStatus = {
    runner: 'claude',
    status: 'ambient',
    activeLabel: 'ambient',
    seats: [
      {
        ...usage,
        accountEmail: 'ann@example.test',
        source: 'native-rpc',
        seat: { profile: 'ambient', active: true },
      },
    ],
  };
  recordMachineSeatIdentities('hostA', [row]);
  assert.throws(() => accountRefFor('claude:ann@example.test'), /key file is damaged/);
  const snapshot = {
    checkedAt: '',
    machines: [{ machine: 'hostA', checkedAt: '', runners: [row] }],
  };
  assert.deepEqual(withAccountRefs(snapshot), snapshot, 'quota and failover keep their snapshot');
  const segments = await noteNativeAccountUsage('hostA', {
    id: 's1',
    runner: 'claude',
    startedAt: new Date().toISOString(),
    liveUsage: {
      sessionKey: '["claude","s1"]',
      runner: 'claude',
      model: 'claude-opus-5',
      available: true,
      inputTokens: 10,
      totalTokens: 10,
      costUsd: 1,
      observedAt: new Date().toISOString(),
    } as LiveSessionUsage,
  });
  assert.deepEqual(
    segments?.map(({ accountRef, through }) => [accountRef, through.totalTokens]),
    [[null, 10]],
  );
});
