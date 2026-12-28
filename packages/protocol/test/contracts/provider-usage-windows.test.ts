import assert from 'node:assert/strict';
import test from 'node:test';

import { providerAccountsStoredData } from '../../src/contracts/provider-accounts.js';
import {
  exhaustedWindowResetsAt,
  nativeSeatQuota,
  providerUsageWindow,
  providerUsageWindows,
  quotaAvailable,
} from '../../src/contracts/provider-usage-windows.js';

test('windows normalize epoch-second resets, derive remaining from used, and drop empty input', () => {
  assert.deepEqual(
    providerUsageWindow('primary', {
      usedPercent: 73,
      windowDurationMins: 10080,
      resetsAt: 1797892111,
    }),
    {
      kind: 'primary',
      usedPercent: 73,
      remainingPercent: 27,
      resetsAt: '2026-12-21T22:28:31.000Z',
      windowMinutes: 10080,
    },
  );
  assert.equal(
    providerUsageWindow('secondary', { resetAt: '2026-12-20T00:00:00Z', remainingPercent: 140 })
      ?.remainingPercent,
    100,
  );
  assert.equal(providerUsageWindow('secondary', null), null);
  assert.equal(providerUsageWindow('primary', { windowDurationMins: 300 }), null);
  assert.deepEqual(
    providerUsageWindows([
      { kind: 'tertiary', usedPercent: 1 },
      { kind: 'secondary', usedPercent: 10 },
    ]).map((window) => window.kind),
    ['secondary'],
  );
});

test('exhausted reset is the latest future reset among windows with nothing remaining', () => {
  const now = Date.parse('2026-12-19T00:00:00Z');
  const windows = providerUsageWindows([
    { kind: 'primary', usedPercent: 100, resetsAt: '2026-12-19T03:00:00Z' },
    { kind: 'secondary', usedPercent: 100, resetsAt: '2026-12-22T00:00:00Z' },
  ]);
  assert.equal(exhaustedWindowResetsAt(windows, now), '2026-12-22T00:00:00.000Z');
  assert.equal(
    exhaustedWindowResetsAt(
      providerUsageWindows([
        { kind: 'primary', usedPercent: 99, resetsAt: '2026-12-19T03:00:00Z' },
      ]),
      now,
    ),
    null,
  );
  assert.equal(
    exhaustedWindowResetsAt(
      providerUsageWindows([
        { kind: 'primary', usedPercent: 100, resetsAt: '2026-12-18T03:00:00Z' },
      ]),
      now,
    ),
    null,
  );
});

test('native seat quota requires windows, a known source and an observation time', () => {
  const windows = [{ kind: 'primary', usedPercent: 5, resetsAt: '2026-12-19T03:00:00Z' }];
  assert.equal(nativeSeatQuota({ windows, source: 'native-rpc' }), undefined);
  assert.equal(nativeSeatQuota({ windows, source: 'scrape', observedAt: 1 }), undefined);
  assert.equal(
    nativeSeatQuota({ windows, source: 'native-event', observedAt: '2026-12-19T00:00:00Z' })
      ?.windows[0]?.remainingPercent,
    95,
  );
});

test('stored provider rows keep runner windows and per-profile seat rows with identity', () => {
  const stored = providerAccountsStoredData({
    machines: [
      {
        machine: 'macwork',
        runners: [
          {
            runner: 'codex',
            status: 'bound',
            activeLabel: 'work',
            usage: {
              accountEmail: 'a@example.com',
              remainingPercent: 27,
              windows: [{ kind: 'primary', usedPercent: 73, resetsAt: '2026-12-21T22:28:31Z' }],
            },
            seats: [
              {
                accountEmail: null,
                remainingPercent: 27,
                seat: { profile: 'work', active: true, token: 'sk-PRIVATE' },
                observedAt: '2026-12-19T00:00:00Z',
                windows: [{ kind: 'primary', usedPercent: 73, resetsAt: '2026-12-21T22:28:31Z' }],
              },
              { accountEmail: null, remainingPercent: 50 },
            ],
          },
        ],
      },
    ],
  });
  const row = stored.machines[0]?.runners[0];
  assert.equal(row?.usage?.windows?.[0]?.remainingPercent, 27);
  assert.deepEqual(
    row?.seats?.map((seat) => seat.seat),
    [{ profile: 'work', active: true }],
  );
  assert.equal(row?.seats?.[0]?.windows?.[0]?.resetsAt, '2026-12-21T22:28:31.000Z');
  assert.equal(Date.parse(row?.seats?.[0]?.observedAt ?? ''), Date.parse('2026-12-19T00:00:00Z'));
});

test('banked resets survive storage, bounded, and count without details', () => {
  const { machines } = providerAccountsStoredData({
    machines: [
      {
        machine: 'mini',
        runners: [
          {
            runner: 'codex',
            resetSupport: 'ready',
            seats: [
              {
                accountEmail: 'a@example.com',
                seat: { profile: 'ambient' },
                resetCredits: {
                  availableCount: 3,
                  options: [
                    { id: 'late', title: 'Full', expiresAt: 1_800_000_000, token: 'sk-PRIVATE' },
                    { id: 'soon', expiresAt: '2026-12-31T00:00:00.000Z' },
                    { id: 'kept', expiresAt: null },
                    { id: 'has space' },
                  ],
                },
              },
              { accountEmail: null, seat: { profile: 'b' }, resetCredits: { availableCount: -1 } },
            ],
          },
          { runner: 'grok', resetSupport: 'maybe' },
        ],
      },
    ],
  });
  const [codex, grok] = machines[0]!.runners;
  assert.equal(codex?.resetSupport, 'ready');
  assert.equal(grok?.resetSupport, undefined);
  assert.deepEqual(codex?.seats?.[0]?.resetCredits, {
    availableCount: 3,
    nextExpiresAt: '2026-12-31T00:00:00.000Z',
    options: [
      { id: 'late', title: 'Full', expiresAt: '2027-01-15T08:00:00.000Z' },
      { id: 'soon', expiresAt: '2026-12-31T00:00:00.000Z' },
      { id: 'kept', expiresAt: null },
    ],
  });
  assert.equal(codex?.seats?.[1]?.resetCredits, undefined);
});

test('only known, positive remaining quota in every window counts as available', () => {
  const window = (remainingPercent: number | null) => ({
    kind: 'primary' as const,
    usedPercent: null,
    remainingPercent,
    resetsAt: null,
    windowMinutes: null,
  });
  assert.equal(quotaAvailable([window(100), window(3)]), true);
  assert.equal(quotaAvailable([window(100), window(0)]), false);
  assert.equal(quotaAvailable([window(100), window(null)]), false);
  assert.equal(quotaAvailable([]), false);
});
