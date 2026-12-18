import { strict as assert } from 'node:assert';
import test from 'node:test';

import { formatResetCountdown, seatQuotaRows, windowLabel } from './seat-quota-model.js';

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
    { kind: 'primary', label: '5h', remaining: 62, resetIn: '3h 12m' },
    { kind: 'secondary', label: '7d', remaining: 27, resetIn: '2d 22h' },
  ]);
  assert.equal(rows[3]?.error, 'signed-out');
  const [reset] = seatQuotaRows(
    { seats: [seat('old', false, [window('primary', 0, '2026-12-18T23:00:00Z')])] },
    NOW,
  );
  assert.deepEqual(reset?.windows, [
    { kind: 'primary', label: '5h', remaining: null, resetIn: 'now' },
  ]);
  assert.deepEqual(seatQuotaRows({}, NOW), []);
});
