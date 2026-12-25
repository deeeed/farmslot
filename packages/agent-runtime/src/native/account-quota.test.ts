import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { observeClaudeAccount } from './account-claude.js';
import {
  claudeGetUsageWindows,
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

test('seat quota store keys samples by runner and profile directory', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'seat-quota-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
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
  let finishTurn = () => {};
  const completed = new Promise<void>((resolve) => (finishTurn = resolve));
  const quotaEvents: unknown[] = [];
  const session = await claudeNativeAdapter.start(
    { cwd: root, executable, env: env(seats[0]!) },
    (event) => {
      if (event.type === 'quota.updated') quotaEvents.push(event.quota);
      if (event.type === 'turn.completed') finishTurn();
    },
  );
  t.after(async () => {
    await session.close();
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  });
  await session.send('hi', 'cmd-1');
  await completed;
  assert.equal(quotaEvents.length, 1, 'rate_limit_event emits a structured quota.updated event');
  const [used, untouched] = await Promise.all(
    seats.map((seat) =>
      observeClaudeAccount({ cwd: root, executable, env: env(seat), quota: true }),
    ),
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

test('claudeGetUsageWindows maps 0-100 get_usage payloads and observeClaudeAccount fails open cleanly', async (t) => {
  assert.deepEqual(
    claudeGetUsageWindows({
      rate_limits_available: true,
      rate_limits: {
        five_hour: null,
        seven_day: { utilization: 100, resets_at: '2026-12-26T15:00:00+00:00' },
      },
    }),
    [
      {
        kind: 'primary',
        usedPercent: 100,
        remainingPercent: 0,
        resetsAt: '2026-12-26T15:00:00.000Z',
        windowMinutes: 10080,
      },
    ],
  );
  assert.deepEqual(claudeGetUsageWindows({ rate_limits_available: false, rate_limits: null }), []);

  const root = mkdtempSync(join(tmpdir(), 'claude-get-usage-'));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = join(root, 'farm');
  const executable = join(root, 'claude');
  const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
  const expiredAt = new Date(Date.now() - 60_000).toISOString();
  writeFileSync(
    executable,
    `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('2.1.354 (Claude Code)'); process.exit(0); }
if (process.argv[2] === 'auth') {
  console.log(JSON.stringify({
    loggedIn: true,
    authMethod: 'claude.ai',
    email: 'probe@example.test',
    orgId: 'org-probe',
    loginExpiresAt: process.env.MOCK_EXPIRED === '1' ? '${expiredAt}' : '${resetsAt}',
  }));
  process.exit(0);
}
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line);
  if (m.type !== 'control_request') return;
  if (m.request?.subtype === 'initialize') {
    return send({type:'control_response',response:{request_id:m.request_id,subtype:'success',response:{}}});
  }
  if (m.request?.subtype === 'get_usage') {
    if (process.env.MOCK_USAGE_FAIL === 'error') {
      return send({type:'control_response',response:{request_id:m.request_id,subtype:'error',error:'unsupported'}});
    }
    return send({
      type:'control_response',
      response:{
        request_id:m.request_id,
        subtype:'success',
        response:{
          rate_limits_available:true,
          rate_limits:{
            five_hour:{utilization:25,resets_at:'${resetsAt}'},
            seven_day:{utilization:100,resets_at:'${resetsAt}'},
          },
        },
      },
    });
  }
});
`,
    { mode: 0o700 },
  );
  const seatDir = join(root, 'seat');
  mkdirSync(seatDir);
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  });

  // Live get_usage returns native-rpc 5h + 7d windows without sending any prompt.
  const live = await observeClaudeAccount({
    cwd: root,
    executable,
    env: { ...process.env, CLAUDE_CONFIG_DIR: seatDir },
    quota: true,
  });
  assert.equal(live.login, 'authenticated');
  assert.equal(live.authHealth, 'expiring_soon');
  assert.equal(live.quota?.source, 'native-rpc');
  assert.deepEqual(
    live.quota?.windows.map((w) => [w.kind, w.usedPercent, w.windowMinutes]),
    [
      ['primary', 25, 300],
      ['secondary', 100, 10080],
    ],
  );

  // Break-path: expired loginExpiresAt surfaces authHealth='expired', and get_usage error fails open to cached seat quota.
  recordSeatQuota('claude', seatDir, {
    windows: [
      {
        kind: 'primary',
        usedPercent: 80,
        remainingPercent: 20,
        resetsAt,
        windowMinutes: 300,
      },
    ],
    source: 'native-event',
    observedAt: new Date().toISOString(),
  });
  const fallback = await observeClaudeAccount({
    cwd: root,
    executable,
    env: {
      ...process.env,
      CLAUDE_CONFIG_DIR: seatDir,
      MOCK_EXPIRED: '1',
      MOCK_USAGE_FAIL: 'error',
    },
    quota: true,
  });
  assert.equal(fallback.login, 'authenticated');
  assert.equal(fallback.authHealth, 'expired');
  assert.equal(fallback.quota?.source, 'native-event');
  assert.equal(fallback.quota?.windows[0]?.usedPercent, 80);
});
