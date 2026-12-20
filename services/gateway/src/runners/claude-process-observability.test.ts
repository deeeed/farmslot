import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildClaudeProcessProbeCommand,
  buildClaudePromptAcceptanceCommand,
  claudeProcessRegistration,
  readClaudeProcessBinding,
  readClaudeProcessState,
  readClaudePromptAcceptance,
  readClaudeSessionBinding,
} from './claude-process-observability.js';
import { makeVars } from './test-fixtures.js';

const registration = {
  pid: 42,
  sessionId: 'saved-review',
  startedAt: 1000,
  status: 'idle',
  statusUpdatedAt: 2000,
};

test('fresh review binding uses the exact process registration and rejects stale or replaced processes', async () => {
  for (const mode of ['current', 'stale', 'replaced']) {
    let processReads = 0;
    const binding = await readClaudeSessionBinding(makeVars(), 'worker', 1500, {
      pane: async () => ({ paneId: '%owned', panePid: '7' }),
      process: async () => ({
        state: 'present',
        pid: mode === 'replaced' && ++processReads > 1 ? '43' : '42',
      }),
      exec: async () => ({
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          record: { ...registration, statusUpdatedAt: mode === 'stale' ? 1100 : 2000 },
          processStartedAt: 900,
          sessionPath: '/sessions/saved-review.jsonl',
        }),
      }),
    });
    if (mode === 'current')
      assert.deepEqual(binding, {
        sessionId: 'saved-review',
        sessionPath: '/sessions/saved-review.jsonl',
        observedAt: 2000,
      });
    else assert.equal(binding, null);
  }
});

test('native registration binds pid generation and an explicit native turn state', () => {
  assert.deepEqual(claudeProcessRegistration(registration, '42', 900), {
    sessionId: 'saved-review',
    status: 'idle',
    observedAt: 2000,
  });
  for (const value of [
    { ...registration, pid: 43 },
    { ...registration, startedAt: 100 },
    { ...registration, status: 'unknown' },
    { ...registration, statusUpdatedAt: 500 },
    { ...registration, sessionId: '../foreign' },
  ])
    assert.equal(claudeProcessRegistration(value, '42', 900), null);
});

test('a turn that ended with background shells running reads as idle', () => {
  // The shape Claude Code 2.1.312 writes to ~/.claude/sessions/<pid>.json, with values replaced.
  const shell = {
    pid: 42,
    sessionId: 'saved-review',
    cwd: '/repo',
    startedAt: 1000,
    procStart: 'Sun Nov  1 22:00:00 2026',
    version: '2.1.312',
    kind: 'interactive',
    entrypoint: 'cli',
    updatedAt: 2000,
    status: 'shell',
    statusUpdatedAt: 2000,
  };
  assert.deepEqual(claudeProcessRegistration(shell, '42', 900), {
    sessionId: 'saved-review',
    status: 'idle',
    observedAt: 2000,
  });
});

test('waiting registration binds the question session without changing busy/idle observations', async () => {
  const vars = makeVars();
  const readers = {
    pane: async () => ({ paneId: '%owned', panePid: '7' }),
    process: async () => ({ state: 'present' as const, pid: '42' }),
    exec: async () => ({
      stdout: JSON.stringify({
        record: { ...registration, status: 'waiting' },
        processStartedAt: 900,
        sessionPath: '/sessions/saved-review.jsonl',
      }),
      stderr: '',
      exitCode: 0,
    }),
  };
  assert.equal(claudeProcessRegistration({ ...registration, status: 'waiting' }, '42', 900), null);
  const binding = await readClaudeProcessBinding(vars, 'worker', readers);
  assert.equal(binding?.status, 'waiting');
  assert.equal(binding?.sessionId, 'saved-review');
  assert.equal(binding?.processPid, '42');
  assert.equal(await readClaudeProcessState(vars, 'worker', readers), null);
});

test('legacy native registration retains identity without claiming a timestamped observation', () => {
  const { statusUpdatedAt: _timestamp, ...legacy } = registration;
  assert.deepEqual(claudeProcessRegistration(legacy, '42', 900), {
    sessionId: 'saved-review',
    status: 'idle',
    observedAt: null,
  });
});

test('native process observation refuses a pane handoff or a replacement runner after its read', async () => {
  const vars = makeVars();
  for (const changed of ['none', 'pane', 'process', 'timestamp'] as const) {
    let probes = 0;
    let panes = 0;
    const state = await readClaudeProcessState(vars, 'review', {
      pane: async () => ({
        paneId: ++panes > 1 && changed === 'pane' ? '%other' : '%owned',
        panePid: '7',
      }),
      process: async () => ({
        state: 'present',
        pid: ++probes > 1 && changed === 'process' ? '43' : '42',
      }),
      exec: async () => ({
        stdout: JSON.stringify({
          record:
            changed === 'timestamp'
              ? { pid: 42, sessionId: 'saved-review', startedAt: 1000, status: 'idle' }
              : registration,
          processStartedAt: 900,
          sessionPath: '/sessions/saved-review.jsonl',
        }),
        stderr: '',
        exitCode: 0,
      }),
    });
    if (changed === 'none') assert.equal(state?.status, 'idle');
    else assert.equal(state, null);
  }
});

test('native exact prompt acceptance excludes subagents, tool results, stale and later inputs', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'claude-prompt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'saved-review.jsonl');
  const row = (text: string, stamp: number, extra = {}) => ({
    type: 'user',
    sessionId: 'saved-review',
    isSidechain: false,
    timestamp: new Date(stamp).toISOString(),
    message: { role: 'user', content: [{ type: 'text', text }] },
    ...extra,
  });
  const read = () =>
    JSON.parse(
      execFileSync(
        'bash',
        ['-c', buildClaudePromptAcceptanceCommand('saved-review', file, 'Current task', 1500)],
        { encoding: 'utf8', timeout: 2000 },
      ),
    );
  const write = (rows: unknown[], partial = false) =>
    writeFileSync(
      file,
      rows.map((value) => JSON.stringify(value)).join('\n') + (partial ? '' : '\n'),
    );
  write([
    row('Current task', 2000),
    row('Different child', 2100, { isSidechain: true }),
    {
      ...row('', 2200),
      message: { role: 'user', content: [{ type: 'tool_result', content: 'Tool output' }] },
    },
  ]);
  assert.equal(read().accepted, true);
  write([row('Current task', 1000)]);
  assert.equal(read().accepted, undefined);
  write([row('Current task', 2000), row('Different task', 2200)]);
  assert.equal(read().accepted, false);
  write([row('Current task', 2000)], true);
  assert.equal(read().accepted, undefined);
});

test('native prompt acceptance rechecks the exact live process after reading its transcript', async () => {
  for (const replace of [false, true]) {
    let calls = 0;
    let changed = false;
    const result = await readClaudePromptAcceptance(
      makeVars(),
      'review',
      'saved-review',
      '/sessions/saved-review.jsonl',
      'Current task',
      1500,
      {
        pane: async () => ({ paneId: '%owned', panePid: '7' }),
        process: async () => ({ state: 'present', pid: changed ? '43' : '42' }),
        exec: async () => {
          calls++;
          if (calls === 2) {
            changed = replace;
            return {
              stdout: JSON.stringify({
                accepted: true,
                observedAt: 2000,
                turnToken: 'saved-review:2000',
              }),
              stderr: '',
              exitCode: 0,
            };
          }
          return {
            stdout: JSON.stringify({
              record: registration,
              processStartedAt: 900,
              sessionPath: '/sessions/saved-review.jsonl',
            }),
            stderr: '',
            exitCode: 0,
          };
        },
      },
    );
    assert.equal(result?.exactPromptMatch ?? false, !replace);
  }
});

test('only the trial a checkout is isolated for adds its home to the process lookup', (t) => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'claude-roots-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'ws/product');
  mkdirSync(repo, { recursive: true });
  const pid = String(process.pid);
  const register = (home: string, sessionId: string, at: Date) => {
    mkdirSync(path.join(home, 'sessions'), { recursive: true });
    mkdirSync(path.join(home, 'projects/key'), { recursive: true });
    const file = path.join(home, 'sessions', `${pid}.json`);
    writeFileSync(file, JSON.stringify({ pid: process.pid, sessionId, cwd: repo, status: 'idle' }));
    utimesSync(file, at, at);
    writeFileSync(path.join(home, 'projects/key', `${sessionId}.jsonl`), '');
  };
  const operator = path.join(root, 'operator');
  const trials = path.join(root, 'ws/.farmslot-runtime/product/.blind-claude');
  const probe = () =>
    JSON.parse(
      execFileSync('bash', ['-c', buildClaudeProcessProbeCommand(pid, repo)], {
        env: { PATH: process.env.PATH, HOME: root, CLAUDE_CONFIG_DIR: operator },
        encoding: 'utf8',
      }),
    ) as { record?: { sessionId: string } };
  const later = new Date(Date.now() + 60_000);
  register(path.join(trials, 'other-run-1'), 'other', later);
  register(operator, 'current', new Date());
  assert.equal(probe().record?.sessionId, 'current', 'an ordinary checkout has no trial home');
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, 'config', 'farmslot.blindRun', 'this-run']);
  assert.equal(probe().record?.sessionId, 'current', 'another trial is never searched');
  register(path.join(trials, 'this-run-1'), 'trial', new Date());
  register(operator, 'stale', new Date('2026-01-01T00:00:00Z'));
  assert.equal(probe().record?.sessionId, 'trial', 'a reused pid in the older home is ignored');
});
