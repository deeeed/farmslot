import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { antigravityUsageWindows } from './account-quota.js';
import { observeAntigravityAccount } from './antigravity.js';

/** `agy usage --json` from agy 1.6.1 on a live account (descriptions trimmed). */
const AGY_USAGE = {
  conversation_id: '',
  status: 'SUCCESS',
  response: 'Gemini Models\tWeekly Limit Remaining\t12%\t2026-12-19T23:48:22Z\n',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'gemini-weekly',
              window: 'weekly',
              remaining_fraction: 0.11729148030281067,
              reset_time: '2026-12-19T23:48:22Z',
            },
            {
              id: 'gemini-5h',
              window: '5h',
              remaining_fraction: 0.8504605293273926,
              reset_time: '2026-12-19T03:53:33Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-weekly', window: 'weekly', remaining_fraction: 1 },
            { id: '3p-5h', window: '5h', remaining_fraction: 1 },
          ],
        },
      ],
    },
  },
};

test('agy usage maps each model group to a 5h primary and weekly secondary window', () => {
  const windows = antigravityUsageWindows(AGY_USAGE);
  assert.deepEqual(
    windows.map((w) => [w.group, w.kind, w.windowMinutes, Math.round(w.remainingPercent ?? -1)]),
    [
      ['Gemini Models', 'secondary', 10080, 12],
      ['Gemini Models', 'primary', 300, 85],
      ['Claude and GPT models', 'secondary', 10080, 100],
      ['Claude and GPT models', 'primary', 300, 100],
    ],
  );
  assert.equal(windows[0]?.resetsAt, '2026-12-19T23:48:22.000Z');
  assert.equal(windows[2]?.resetsAt, null);
  assert.deepEqual(antigravityUsageWindows({ ...AGY_USAGE, status: 'ERROR' }), []);
  assert.deepEqual(antigravityUsageWindows({ status: 'SUCCESS', command: { data: {} } }), []);
  const unknown = { window: 'monthly', remaining_fraction: 0.5 };
  assert.deepEqual(
    antigravityUsageWindows({
      status: 'SUCCESS',
      command: { data: { groups: [{ name: 'X', buckets: [unknown, null, 'toString'] }] } },
    }),
    [],
  );
});

/** Minimal agy: `--version`, ACP initialize + session/list, and optionally `usage --json`. */
const AGY = `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.6.1'); process.exit(0); }
if (args[0] === 'usage') {
  if (process.env.AGY_SWAP_FILE) require('node:fs').writeFileSync(process.env.AGY_SWAP_FILE, process.env.AGY_SWAP_LOGIN);
  if (!process.env.AGY_USAGE) { console.error('unknown command "usage"'); process.exit(2); }
  if (process.env.AGY_USAGE === 'fail') { console.error('quota service unavailable'); process.exit(1); }
  console.log(process.env.AGY_USAGE);
  process.exit(0);
}
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  const result = m.method === 'initialize' ? { protocolVersion: 1 } : { sessions: [] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
});
`;

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'farmslot-agy-usage-'));
  const bin = join(home, '.local', 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'agy'), AGY);
  chmodSync(join(bin, 'agy'), 0o700);
  return { home, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

test('agy found only in ~/.local/bin reports quota windows; older agy keeps its login', async () => {
  const { home, cleanup } = fixture();
  try {
    // PATH excludes ~/.local/bin, like a launchd-started gateway or node service.
    const env = { HOME: home, PATH: '/usr/bin:/bin', AGY_USAGE: JSON.stringify(AGY_USAGE) };
    const live = await observeAntigravityAccount({ cwd: home, env, quota: true });
    assert.equal(live.login, 'authenticated');
    assert.equal(live.executable?.endsWith('/.local/bin/agy'), true);
    assert.equal(live.quota?.source, 'native-rpc');
    assert.deepEqual(
      live.quota?.windows.map((w) => `${w.group}:${w.kind}`),
      [
        'Gemini Models:secondary',
        'Gemini Models:primary',
        'Claude and GPT models:secondary',
        'Claude and GPT models:primary',
      ],
    );

    const loginOnly = await observeAntigravityAccount({ cwd: home, env });
    assert.equal(loginOnly.quota, undefined);

    const older = await observeAntigravityAccount({
      cwd: home,
      env: { HOME: home, PATH: '/usr/bin:/bin' },
      quota: true,
    });
    assert.equal(older.login, 'authenticated');
    assert.equal(older.quota, undefined);
    assert.equal(older.quotaError, 'unsupported');

    // A build with `usage` whose read fails keeps its login and asks to retain the last sample.
    const failed = await observeAntigravityAccount({
      cwd: home,
      env: { ...env, AGY_USAGE: 'fail' },
      quota: true,
    });
    assert.equal(failed.login, 'authenticated');
    assert.equal(failed.quotaError, 'read-failed');
  } finally {
    cleanup();
  }
});

test('the account is named only by the token file, and only when it did not change', async () => {
  const { home, cleanup } = fixture();
  const file = join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  const login = (email: string) => JSON.stringify({ id_token_email: email, token: 'SECRET-TOKEN' });
  const observe = async (extra: NodeJS.ProcessEnv = {}) => {
    const env = {
      HOME: home,
      PATH: '/usr/bin:/bin',
      AGY_USAGE: JSON.stringify(AGY_USAGE),
      ...extra,
    };
    const state = await observeAntigravityAccount({ cwd: home, env, quota: true });
    assert.equal(state.login, 'authenticated');
    assert.equal(state.quota?.windows.length, 4);
    assert.doesNotMatch(JSON.stringify(state), /SECRET-TOKEN/);
    return [state.identity?.email, state.identityQuality];
  };
  try {
    const nameless = await observe();
    assert.equal(nameless[0], undefined);
    mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    writeFileSync(file, login('ann@example.test'));
    assert.deepEqual(await observe(), ['ann@example.test', 'display-only']);
    // `agy usage` runs between the two reads; here it signs in as someone else.
    const swap = { AGY_SWAP_FILE: file, AGY_SWAP_LOGIN: login('bob@example.test') };
    assert.deepEqual(await observe(swap), nameless);
    writeFileSync(file, '{"id_token_email": "ann@exa');
    assert.deepEqual(await observe(), nameless);
    rmSync(file);
    assert.deepEqual(await observe(), nameless);
  } finally {
    cleanup();
  }
});
