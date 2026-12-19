import assert from 'node:assert/strict';
import test from 'node:test';

import type { ProviderAccountsSnapshot } from '@farmslot/protocol';

import { stripAnsi } from '../colors.js';

import { formatQuotaReport, quotaReport } from './quota.js';

const NOW = Date.parse('2026-12-19T00:00:00Z');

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
            ],
          },
        },
        {
          runner: 'codex',
          status: 'bound',
          activeLabel: 'work',
          usage: null,
          seats: [
            {
              accountEmail: null,
              remainingPercent: null,
              usedPercent: null,
              resetsAt: null,
              loginMethod: null,
              source: null,
              seat: { profile: 'work', active: true },
              error: 'signed-out\n\x1b[2Jforged  row',
            },
          ],
        },
      ],
    },
    { machine: 'mini', checkedAt: '', reachable: false, runners: [] },
  ],
};

test('quota report lists one line per window with exact reset and flags unreachable hosts', () => {
  const report = quotaReport(snapshot, NOW);
  assert.deepEqual(report.unreachable, ['mini']);
  assert.equal(report.rows[0]?.windows[0]?.resetsAt, '2026-12-19T23:48:22Z');
  const lines = stripAnsi(formatQuotaReport(report)).split('\n');
  const line = (text: string) => lines.find((entry) => entry.includes(text))?.split(/\s{2,}/);
  assert.deepEqual(line('Gemini Models 7d'), [
    'macwork',
    'antigravity',
    'ambient',
    'Gemini Models 7d',
    '12%',
    '23h 48m',
    '',
  ]);
  assert.deepEqual(line('Gemini Models 5h')?.slice(3, 6), ['Gemini Models 5h', '85%', '-']);
  // Node-reported text cannot add lines or escape sequences to the table.
  assert.deepEqual(line('codex')?.slice(2), ['work', '-', '-', '-', 'signed-out [2Jforged', 'row']);
  assert.ok(!formatQuotaReport(report).includes('\x1b[2J'));
  assert.ok(lines.some((entry) => entry.startsWith('Unreachable: mini')));
});
