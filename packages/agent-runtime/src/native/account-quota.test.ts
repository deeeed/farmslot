import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { observeClaudeAccount } from './account-claude.js';
import {
  claudeRateLimitWindows,
  codexRateLimitWindows,
  readSeatQuota,
  recordSeatQuota,
} from './account-quota.js';
import { claudeNativeAdapter } from './claude.js';

test('codex rate-limit snapshot maps primary and secondary windows with exact resets', () => {
  const windows = codexRateLimitWindows({
    limitId: 'codex',
    primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1797600000 },
    secondary: { usedPercent: 73, windowDurationMins: 10080, resetsAt: 1797892111 },
    planType: 'pro',
  });
  assert.deepEqual(
    windows.map(({ kind, remainingPercent, windowMinutes, resetsAt }) => ({
      kind,
      remainingPercent,
      windowMinutes,
      resetsAt,
    })),
    [
      {
        kind: 'primary',
        remainingPercent: 60,
        windowMinutes: 300,
        resetsAt: '2026-12-18T13:20:00.000Z',
      },
      {
        kind: 'secondary',
        remainingPercent: 27,
        windowMinutes: 10080,
        resetsAt: '2026-12-21T22:28:31.000Z',
      },
    ],
  );
  assert.deepEqual(codexRateLimitWindows({ primary: null, secondary: null }), []);
});

test('claude rate_limit_event utilization becomes 5h primary and 7d secondary windows', () => {
  // Shape captured from a live `claude -p --output-format stream-json` session.
  const weeklyOnly = claudeRateLimitWindows({
    status: 'allowed',
    resetsAt: 1797692400,
    rateLimitType: 'seven_day',
    unifiedWindows: { seven_day: { utilization: 0.42, resetsAt: 1797692400, status: 'allowed' } },
  });
  assert.deepEqual(weeklyOnly, [
    {
      kind: 'primary',
      usedPercent: 42,
      remainingPercent: 58,
      resetsAt: '2026-12-19T15:00:00.000Z',
      windowMinutes: 10080,
    },
  ]);
  const both = claudeRateLimitWindows({
    unifiedWindows: {
      five_hour: { utilization: 1, resetsAt: 1797600000 },
      seven_day: { utilization: 0.5, resetsAt: 1797692400 },
    },
  });
  assert.deepEqual(
    both.map((window) => [window.kind, window.remainingPercent, window.windowMinutes]),
    [
      ['primary', 0, 300],
      ['secondary', 50, 10080],
    ],
  );
  assert.deepEqual(claudeRateLimitWindows({ status: 'allowed' }), []);
});

test('seat quota store keys samples by runner and profile directory', () => {
  const home = mkdtempSync(join(tmpdir(), 'seat-quota-'));
  const quota = {
    windows: claudeRateLimitWindows({
      unifiedWindows: { five_hour: { utilization: 0.25, resetsAt: 1797600000 } },
    }),
    source: 'native-event' as const,
    observedAt: '2026-12-19T00:00:00.000Z',
  };
  recordSeatQuota('claude', '/tmp/profile-a', quota, home);
  const beforeReset = Date.parse('2026-12-18T13:00:00.000Z');
  assert.deepEqual(readSeatQuota('claude', '/tmp/profile-a', home, beforeReset), quota);
  const afterReset = Date.parse('2026-12-18T13:20:01.000Z');
  assert.equal(readSeatQuota('claude', '/tmp/profile-a', home, afterReset), undefined);
  assert.equal(readSeatQuota('claude', '/tmp/profile-b', home, beforeReset), undefined);
  assert.equal(readSeatQuota('codex', '/tmp/profile-a', home, beforeReset), undefined);
  assert.match(readFileSync(join(home, 'native-seat-quota.json'), 'utf8'), /native-event/);
});

test('a native Claude session records its event and only that profile seat reports it', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'seat-quota-adapter-'));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = join(root, 'farm');
  const executable = join(root, 'claude');
  const resetsAt = Math.floor(Date.now() / 1000) + 3600;
  writeFileSync(
    executable,
    `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('1.0.0'); process.exit(0); }
if (process.argv[2] === 'auth') { console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai'})); process.exit(0); }
const session_id = process.argv[process.argv.indexOf('--session-id') + 1];
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if (m.type === 'control_request') return send({type:'control_response',response:{request_id:m.request_id,subtype:'success',response:{}}});
 if (m.type !== 'user') return;
 send({...m,session_id});
 send({type:'rate_limit_event',session_id,rate_limit_info:{unifiedWindows:{five_hour:{utilization:1,resetsAt:${resetsAt}},seven_day:{utilization:0.5,resetsAt:${resetsAt}}}}});
 send({type:'result',session_id,subtype:'success',is_error:false});
});
`,
    { mode: 0o700 },
  );
  const seats = ['a', 'b'].map((name) => join(root, name));
  for (const seat of seats) mkdirSync(seat);
  const env = (seat: string) => ({ ...process.env, CLAUDE_CONFIG_DIR: seat });
  let done = false;
  const session = await claudeNativeAdapter.start(
    { cwd: root, executable, env: env(seats[0]!) },
    (event) => {
      if (event.type === 'turn.completed') done = true;
    },
  );
  t.after(async () => {
    await session.close();
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  });
  await session.send('hi', 'cmd-1');
  const deadline = Date.now() + 4_000;
  while (!done) {
    assert(Date.now() < deadline, 'Claude turn timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const [used, untouched] = await Promise.all(
    seats.map((seat) => observeClaudeAccount({ cwd: root, executable, env: env(seat) })),
  );
  assert.deepEqual(
    used?.quota?.windows.map((window) => [window.kind, window.remainingPercent]),
    [
      ['primary', 0],
      ['secondary', 50],
    ],
  );
  assert.equal(untouched?.login, 'authenticated');
  assert.equal(untouched?.quota, undefined);
});
