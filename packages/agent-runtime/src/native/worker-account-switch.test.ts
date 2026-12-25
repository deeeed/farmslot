import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { NativeProfileInfo } from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { addNativeProfile } from './account-profiles.js';
import { NativeSessionClient } from './client.js';
import { bridgeCodexRollout } from './codex-rollout-bridge.js';
import { setup, stopNativeStack } from './durability.test-support.js';
import { missingNativeHostCapability } from './host-capabilities.js';
import { decodeRequest } from './ipc.js';
import { NativeSessionManager } from './manager.js';
import {
  NATIVE_WORKER_CLOSE,
  NATIVE_WORKER_RESUME,
  type NativeWorkerLaunch,
} from './worker-launch.js';
import { routeNativeWorkerSession } from './worker-service.js';

const SECRET = 'sk-ant-oat01-must-never-be-journaled';

/** Saves its conversation like Claude Code, reports a spent window, and fails turns while it is spent. */
const claudeFixture = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
if (process.argv.includes('--version')) { console.log('2.1.354 (Claude Code)'); process.exit(0); }
const args = process.argv.slice(2);
const cfg = process.env.CLAUDE_CONFIG_DIR;
fs.appendFileSync('argv-log.jsonl', JSON.stringify({ args, cfg, token: process.env.CLAUDE_CODE_OAUTH_TOKEN || null }) + '\\n');
const resume = args.indexOf('--resume');
const sid = resume >= 0 ? args[resume + 1] : args[args.indexOf('--session-id') + 1];
const file = path.join(cfg, 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'), sid + '.jsonl');
if (resume >= 0 && !fs.existsSync(file)) { console.error('No conversation found'); process.exit(1); }
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'control_request') {
    send({ type: 'control_response', response: { request_id: m.request_id, subtype: 'success', response: {} } });
    return;
  }
  if (m.type !== 'user') return;
  send({ ...m, session_id: sid });
  send({ type: 'stream_event', session_id: sid, event: { type: 'message_start', message: { id: 'msg-1' } } });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ type: 'user', sessionId: sid }) + '\\n');
  const spent = fs.existsSync(path.join(cfg, 'spent'));
  if (spent) send({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', unifiedWindows: { five_hour: { utilization: 1, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } } });
  send({ type: 'result', session_id: sid, subtype: 'success', is_error: spent, result: spent ? 'limit' : 'ok', total_cost_usd: 0.25, usage: { input_tokens: 10, output_tokens: 5 } });
});`;

async function settled(manager: NativeSessionManager, id: string, commandId: string) {
  const deadline = Date.now() + 4000;
  for (;;) {
    const command = manager.read('owner', id).commands.find((c) => c.commandId === commandId);
    if (command?.outcome) return command.outcome;
    assert.ok(Date.now() < deadline, `${commandId} settles`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('a stopped worker resumes its conversation on another account of the same scope and tier', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'native-worker-switch-'));
  const cwd = join(root, 'repo');
  const source = join(root, 'spent-seat');
  const binary = join(root, 'claude');
  mkdirSync(cwd);
  mkdirSync(source);
  writeFileSync(join(source, 'spent'), '');
  writeFileSync(binary, claudeFixture);
  chmodSync(binary, 0o700);
  const saved = { ...process.env };
  Object.assign(process.env, { HOME: root, FARMSLOT_HOME: join(root, 'farm') });
  delete process.env.FARMSLOT_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  const manager = new NativeSessionManager(join(root, 'state'));
  let sessionId = '';
  t.after(async () => {
    if (sessionId) await manager.close('owner', sessionId);
    process.env = saved;
    rmSync(root, { recursive: true, force: true });
  });
  const config = currentFarmPaths('node').config;
  const work = await addNativeProfile(
    { profileId: 'work-b', runner: 'claude', scope: 'work' },
    config,
  );
  const personal = await addNativeProfile({ profileId: 'mine', runner: 'claude' }, config);

  const spent = await addNativeProfile(
    { profileId: 'work-a', runner: 'claude', scope: 'work', directory: source },
    config,
  );

  const from: NativeWorkerLaunch = {
    leaseId: randomUUID(),
    executable: binary,
    safetyTier: 'full-auto',
    environment: { set: { CLAUDE_CODE_OAUTH_TOKEN: SECRET }, unset: ['CLAUDE_CONFIG_DIR'] },
  };
  const target: NativeWorkerLaunch = {
    leaseId: from.leaseId,
    executable: binary,
    safetyTier: 'full-auto',
    environment: { set: { CLAUDE_CODE_OAUTH_TOKEN: SECRET }, unset: [] },
  };
  const before = await manager.ensure(
    'owner',
    {
      sessionId: randomUUID(),
      runner: 'claude',
      cwd,
      profileId: spent.id,
      accountContextId: spent.accountContextId,
    },
    from,
  );
  sessionId = before.id;
  const { leaseId } = from;
  await manager.send('owner', before.id, 'cmd-1', 'work');
  assert.equal(await settled(manager, before.id, 'cmd-1'), 'failed');

  const request = (profile: NativeProfileInfo) => ({
    sessionId: before.id,
    resumeSessionId: before.nativeSessionId,
    runner: 'claude',
    cwd,
    generation: before.generation,
    commandId: randomUUID(),
    profileId: profile.id,
    accountContextId: profile.accountContextId,
    accountSwitch: { from, scope: 'work' as const, privacyTier: 'employer' as const },
  });
  await assert.rejects(manager.resumeWorker('owner', request(work), target), /Close the current/);
  // Closing for a switch needs the failed turn to be the worker's last input still.
  await assert.rejects(
    manager.closeWorker('owner', before.id, before.generation, leaseId, 'cmd-0'),
    /took new input/,
  );
  assert.equal(manager.inspect('owner', before.id).state, 'idle');
  await manager.closeWorker('owner', before.id, before.generation, leaseId, 'cmd-1');

  // Every refusal leaves the stopped worker on its own account, with nothing copied.
  const { accountSwitch: _omitted, ...unswitched } = request(work);
  await assert.rejects(manager.resumeWorker('owner', unswitched, target), /account execution/);
  await assert.rejects(
    manager.resumeWorker('owner', request(personal), target),
    /scope "personal" differs/,
  );
  await assert.rejects(
    manager.resumeWorker(
      'owner',
      { ...request(personal), accountSwitch: { from, scope: 'personal', privacyTier: 'employer' } },
      target,
    ),
    /worker's own account is not in scope "personal"/,
  );
  await assert.rejects(
    manager.resumeWorker(
      'owner',
      { ...request(work), accountSwitch: { from, scope: 'work', privacyTier: 'personal' } },
      target,
    ),
    /not permitted for privacy tier "personal"/,
  );
  await assert.rejects(
    manager.resumeWorker('owner', request(work), { ...target, safetyTier: 'dangerous' }),
    /preserve its recorded launch/,
  );
  await assert.rejects(
    manager.resumeWorker(
      'owner',
      {
        ...request(work),
        accountSwitch: { ...request(work).accountSwitch, from: { ...from, effort: 'high' } },
      },
      { ...target, effort: 'high' },
    ),
    /preserve its recorded launch/,
  );
  const accounts = join(config, 'provider-accounts.json');
  const registered = readFileSync(accounts, 'utf8');
  writeFileSync(accounts, registered.replace(spent.accountContextId, randomUUID()));
  await assert.rejects(
    manager.resumeWorker('owner', request(work), target),
    /no longer registered/,
  );
  writeFileSync(accounts, registered);
  assert.equal(existsSync(join(work.directory, 'projects')), false);
  assert.equal(manager.read('owner', before.id).session.generation, before.generation);

  const next = await manager.resumeWorker('owner', request(work), target);
  assert.equal(next.id, before.id);
  assert.equal(next.nativeSessionId, before.nativeSessionId);
  assert.equal(next.profileId, 'work-b');
  await manager.send('owner', next.id, 'cmd-2', 'continue');
  assert.equal(await settled(manager, next.id, 'cmd-2'), 'completed');

  const transcript = readdirSync(join(work.directory, 'projects')).map((dir) =>
    join(work.directory, 'projects', dir, `${before.nativeSessionId}.jsonl`),
  );
  assert.equal(transcript.length, 1);
  assert.equal(statSync(transcript[0]!).mode & 0o777, 0o600);
  assert.equal(readFileSync(transcript[0]!, 'utf8').trim().split('\n').length, 2);

  const launches = readFileSync(join(cwd, 'argv-log.jsonl'), 'utf8').trim().split('\n');
  const last = JSON.parse(launches.at(-1)!) as { args: string[]; cfg: string; token: unknown };
  assert.ok(last.args.includes('--allow-account-switch'));
  assert.equal(last.cfg, work.directory);
  assert.equal(last.token, null, 'a profile uses its own sign-in');

  // The switched launch is the recorded one now: a later plain recovery keeps the new account.
  await manager.closeWorker('owner', next.id, next.generation, leaseId);
  const { accountSwitch: _done, ...recovery } = request(work);
  const recovered = await manager.resumeWorker(
    'owner',
    { ...recovery, generation: next.generation },
    target,
  );
  assert.equal(recovered.profileId, 'work-b');

  const events = manager.read('owner', next.id, undefined, 500).events;
  const switched = events.filter((event) => event.type === 'account.switched');
  assert.equal(switched.length, 1);
  assert.deepEqual(switched[0]!.data, {
    runner: 'claude',
    trigger: 'quota-exhausted',
    fromProfileId: 'work-a',
    fromAccountLabel: null,
    toProfileId: 'work-b',
    fromAccountContextId: before.accountContextId,
    toAccountContextId: work.accountContextId,
    scope: 'work',
    privacyTier: 'employer',
    bridgedTranscript: true,
    costBeforeSwitch: (switched[0]!.data as { costBeforeSwitch: unknown }).costBeforeSwitch,
  });
  const cost = (switched[0]!.data as { costBeforeSwitch: { usd: number; inputTokens: number } })
    .costBeforeSwitch;
  assert.equal(cost.usd, 0.25);
  assert.equal(cost.inputTokens, 10);
  const journals = readdirSync(join(root, 'state'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'));
  assert.ok(journals.length > 0);
  for (const text of journals) assert.ok(!text.includes(SECRET));
});

test('the guard on a switch close reaches the native host through the worker route', async () => {
  const fixture = setup();
  const client = new NativeSessionClient(fixture.root);
  try {
    const leaseId = randomUUID();
    const session = await client.ensureWorker(
      'owner',
      { sessionId: randomUUID(), runner: 'codex', cwd: fixture.cwd },
      {
        leaseId,
        executable: join(fixture.cwd, 'codex'),
        safetyTier: 'sandboxed',
        environment: { set: {}, unset: [] },
      },
    );
    await assert.rejects(
      routeNativeWorkerSession(client, 'owner', NATIVE_WORKER_CLOSE, {
        sessionId: session.id,
        generation: session.generation,
        leaseId,
        ifFailedCommandId: 'the-failed-turn',
      }),
      /took new input/,
    );
    assert.equal((await client.read('owner', session.id)).session.state, 'idle');
  } finally {
    await stopNativeStack(fixture);
  }
});

test('a Codex conversation is copied privately to a home with another sessions directory', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-rollout-'));
  try {
    const threadId = randomUUID();
    const day = join('2026', '12', '25');
    const name = `rollout-2026-12-25T10-00-00-${threadId}.jsonl`;
    const [slot, shared, profile] = ['slot', 'shared', 'profile'].map((dir) => join(root, dir));
    mkdirSync(join(slot!, 'sessions', day), { recursive: true });
    mkdirSync(join(shared!, 'sessions'), { recursive: true });
    mkdirSync(profile!);
    symlinkSync(join(shared!, 'sessions'), join(profile!, 'sessions'));
    writeFileSync(join(slot!, 'sessions', day, name), 'conversation\n', { mode: 0o644 });
    writeFileSync(join(slot!, 'auth.json'), SECRET);

    const move = { sourceHome: slot!, targetHome: profile!, threadId };
    assert.deepEqual(await bridgeCodexRollout(move), { available: true, bridged: true });
    const copied = join(shared!, 'sessions', day, name);
    assert.equal(readFileSync(copied, 'utf8'), 'conversation\n');
    assert.equal(statSync(copied).mode & 0o777, 0o600);
    assert.equal(existsSync(join(profile!, 'auth.json')), false);
    // Two profiles of one node share the directory, so there is nothing to copy.
    assert.deepEqual(await bridgeCodexRollout({ ...move, sourceHome: shared! }), {
      available: true,
      bridged: false,
    });
    assert.deepEqual(await bridgeCodexRollout({ ...move, threadId: randomUUID() }), {
      available: false,
      bridged: false,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the account switch survives IPC, is validated there, and needs a host that enforces it', () => {
  const launch = {
    leaseId: randomUUID(),
    safetyTier: 'full-auto',
    environment: { set: {}, unset: [] },
  };
  const decode = (accountSwitch: unknown) =>
    decodeRequest({
      method: NATIVE_WORKER_RESUME,
      owner: 'owner',
      params: {
        sessionId: randomUUID(),
        runner: 'claude',
        cwd: '/repo',
        generation: 'generation',
        commandId: 'command',
        resumeSessionId: 'saved',
        profileId: 'work-b',
        accountContextId: randomUUID(),
        accountSwitch,
      },
      launch,
    });
  const request = decode({ from: launch, scope: 'work', privacyTier: 'employer' });
  assert.equal(request.method, NATIVE_WORKER_RESUME);
  if (request.method !== NATIVE_WORKER_RESUME) throw new Error('Wrong request');
  assert.deepEqual(request.params.accountSwitch, {
    from: launch,
    scope: 'work',
    privacyTier: 'employer',
  });
  assert.throws(() => decode({ from: launch, scope: 'work' }), /known scope and privacy tier/);
  const close = decodeRequest({
    method: NATIVE_WORKER_CLOSE,
    owner: 'owner',
    id: randomUUID(),
    generation: 'generation',
    leaseId: 'lease',
    ifFailedCommandId: 'command',
  });
  assert.equal('ifFailedCommandId' in close && close.ifFailedCommandId, 'command');
  const host = {
    pid: 1,
    token: '',
    socket: '',
    supportsProfiles: true,
    supportsWorkers: true,
    supportsWorkerResumeFence: true,
    conversationStreaming: 1 as const,
  };
  assert.match(missingNativeHostCapability(request, host)!, /worker account switches/);
  assert.match(missingNativeHostCapability(close, host)!, /worker account switches/);
  assert.equal(
    missingNativeHostCapability(request, { ...host, supportsWorkerAccountSwitch: true }),
    undefined,
  );
});
