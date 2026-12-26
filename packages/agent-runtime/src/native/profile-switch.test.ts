import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { addNativeProfile } from './account-profiles.js';
import { claudeProjectDirName } from './claude-transcript-bridge.js';
import { NativeSessionManager } from './manager.js';

const claudeFixture = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
if (process.argv.includes('--version')) {
  console.log('2.1.354 (Claude Code)');
  process.exit(0);
}
const args = process.argv.slice(2);
fs.appendFileSync('argv-log.jsonl', JSON.stringify({
  args,
  claudeConfigDir: process.env.CLAUDE_CONFIG_DIR || '',
}) + '\\n');
const resumeIdx = args.indexOf('--resume');
const sidIdx = args.indexOf('--session-id');
const sid = resumeIdx >= 0 ? args[resumeIdx + 1] : args[sidIdx + 1];
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'control_request') {
    send({
      type: 'control_response',
      response: { request_id: m.request_id, subtype: 'success', response: {} },
    });
    return;
  }
  if (m.type === 'user') {
    send({ ...m, session_id: sid });
    send({ type: 'stream_event', session_id: sid, event: { type: 'message_start', message: { id: 'msg-1' } } });
    if (fs.existsSync('hold-turn')) return;
    const cfgDir = process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME, '.claude');
    const slug = process.cwd().replace(/[^A-Za-z0-9]/g, '-');
    const projDir = path.join(cfgDir, 'projects', slug);
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, sid + '.jsonl'), JSON.stringify({ type: 'user', sessionId: sid }) + '\\n');
    send({ type: 'assistant', session_id: sid, message: { content: [{ type: 'text', text: 'ok' }] } });
    send({ type: 'result', session_id: sid, subtype: 'success', is_error: false, result: 'ok' });
  }
});`;

/** A manager over the fake Claude in an empty farm; every session it created is closed after. */
function claudeFarm(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'native-profile-switch-'));
  const cwd = join(root, 'repo');
  const binDir = join(root, 'bin');
  const farmHome = join(root, 'farm-home');
  const stateRoot = join(root, 'state');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(farmHome, { recursive: true });
  writeFileSync(join(binDir, 'claude'), claudeFixture);
  chmodSync(join(binDir, 'claude'), 0o700);

  const prevEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    FARMSLOT_HOME: process.env.FARMSLOT_HOME,
    FARMSLOT_CONFIG_DIR: process.env.FARMSLOT_CONFIG_DIR,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  };
  process.env.PATH = binDir + delimiter + (prevEnv.PATH ?? '');
  process.env.HOME = root;
  process.env.FARMSLOT_HOME = farmHome;
  delete process.env.FARMSLOT_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  const configDir = currentFarmPaths('node').config;
  mkdirSync(configDir, { recursive: true });

  const manager = new NativeSessionManager(stateRoot);
  t.after(async () => {
    for (const { id } of manager.list('owner-a'))
      await manager.close('owner-a', id).catch(() => {});
    for (const [key, val] of Object.entries(prevEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    rmSync(root, { recursive: true, force: true });
  });
  return { cwd, configDir, manager, stateRoot };
}

/** Sends a turn and waits for it to complete. */
async function runTurn(manager: NativeSessionManager, sessionId: string, commandId: string) {
  await manager.send('owner-a', sessionId, commandId, 'hello');
  const deadline = Date.now() + 3000;
  while (
    manager.read('owner-a', sessionId).commands.find((c) => c.commandId === commandId)?.state !==
    'completed'
  ) {
    assert.ok(Date.now() < deadline, 'turn completes');
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('switchProfile bridges Claude JSONL, enforces turn/owner/privacy guards, emits account.switched, and passes --allow-account-switch on resume', async (t) => {
  const { cwd, configDir, manager } = claudeFarm(t);

  const personal = await addNativeProfile(
    { profileId: 'personal-seat', runner: 'claude', scope: 'personal', failoverPriority: 2 },
    configDir,
    process.env,
  );
  const work = await addNativeProfile(
    { profileId: 'work-seat', runner: 'claude', scope: 'work', failoverPriority: 1 },
    configDir,
    process.env,
  );

  const created = await manager.create('owner-a', {
    runner: 'claude',
    cwd,
    profileId: personal.id,
    accountContextId: personal.accountContextId,
  });
  const sessionId = created.id;

  // Run one turn so a transcript JSONL exists in personal's CLAUDE_CONFIG_DIR.
  await runTurn(manager, sessionId, 'cmd-1');

  // Wrong owner is refused.
  await assert.rejects(
    manager.switchProfile('owner-b', sessionId, {
      profileId: work.id,
      accountContextId: work.accountContextId,
    }),
    /not found|owned/i,
  );

  // Privacy tier guard: employer refuses personal scope.
  await assert.rejects(
    manager.switchProfile('owner-a', sessionId, {
      profileId: personal.id,
      accountContextId: personal.accountContextId,
      privacyTier: 'employer',
    }),
    /not permitted for privacy tier/i,
  );

  // Refuse mid-turn while a turn is actively running.
  writeFileSync(join(cwd, 'hold-turn'), '1');
  await manager.send('owner-a', sessionId, 'cmd-busy', 'still running');
  const runningDeadline = Date.now() + 2000;
  while (manager.inspect('owner-a', sessionId).state !== 'running') {
    assert.ok(Date.now() < runningDeadline, 'turn enters running state');
    await new Promise((r) => setTimeout(r, 10));
  }
  await assert.rejects(
    manager.switchProfile('owner-a', sessionId, {
      profileId: work.id,
      accountContextId: work.accountContextId,
    }),
    (err: unknown) => (err as { code?: string }).code === 'NATIVE_SESSION_BUSY',
  );
  rmSync(join(cwd, 'hold-turn'), { force: true });
  await manager.close('owner-a', sessionId);

  // Unintended context drift on resume (without calling switchProfile) MUST still fail.
  await assert.rejects(
    manager.create('owner-a', {
      runner: 'claude',
      cwd,
      resumeSessionId: created.nativeSessionId,
      profileId: work.id,
      accountContextId: work.accountContextId,
    }),
    /Resume must preserve the native account execution context/,
  );

  // Explicit between-turn switchProfile succeeds (employer tier allows work scope).
  const switched = await manager.switchProfile('owner-a', sessionId, {
    profileId: work.id,
    accountContextId: work.accountContextId,
    privacyTier: 'employer',
  });
  assert.equal(switched.profileId, work.id);
  assert.equal(switched.accountContextId, work.accountContextId);

  // Transcript was bridged into work profile's CLAUDE_CONFIG_DIR.
  const bridgedPath = join(
    work.directory,
    'projects',
    claudeProjectDirName(realpathSync(cwd)),
    `${created.nativeSessionId}.jsonl`,
  );
  assert.equal(existsSync(bridgedPath), true);

  // Structured account.switched event recorded in journal with zero secrets.
  const page = manager.read('owner-a', sessionId);
  const switchedEvent = page.events.find((e) => e.type === 'account.switched');
  assert.ok(switchedEvent);
  assert.equal(switchedEvent!.data?.fromProfileId, personal.id);
  assert.equal(switchedEvent!.data?.toProfileId, work.id);
  assert.equal(switchedEvent!.data?.bridgedTranscript, true);

  // Resuming now succeeds and passes --allow-account-switch under work's CLAUDE_CONFIG_DIR.
  const resumed = await manager.create('owner-a', {
    runner: 'claude',
    cwd,
    resumeSessionId: created.nativeSessionId,
    profileId: work.id,
    accountContextId: work.accountContextId,
  });
  assert.equal(resumed.profileId, work.id);
  assert.equal(resumed.state, 'idle');

  const launches = readFileSync(join(cwd, 'argv-log.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { args: string[]; claudeConfigDir: string });
  const resumeLaunch = launches.at(-1)!;
  assert.ok(resumeLaunch.args.includes('--resume'));
  assert.ok(resumeLaunch.args.includes(created.nativeSessionId));
  assert.ok(resumeLaunch.args.includes('--allow-account-switch'));
  assert.equal(resumeLaunch.claudeConfigDir, work.directory);

  // If the source transcript is missing on a session that has prior turns, switchProfile refuses
  // without mutating persisted profileId or accountContextId.
  await manager.close('owner-a', sessionId);
  rmSync(bridgedPath, { force: true });
  await assert.rejects(
    manager.switchProfile('owner-a', sessionId, {
      profileId: personal.id,
      accountContextId: personal.accountContextId,
    }),
    /source session transcript was not found/i,
  );
  const unchanged = manager.inspect('owner-a', sessionId);
  assert.equal(unchanged.profileId, work.id);
  assert.equal(unchanged.accountContextId, work.accountContextId);
});

test('setModel stops an idle runner, records model.switched, and the resume starts on the new setting', async (t) => {
  const { cwd, manager, stateRoot } = claudeFarm(t);
  const created = await manager.create('owner-a', {
    runner: 'claude',
    cwd,
    model: 'opus',
    effort: 'high',
  });
  const { id } = created;
  const refused = (code: string) => (error: unknown) => (error as { code?: string }).code === code;

  // Nothing is saved to resume before the first message.
  await assert.rejects(
    manager.setModel('owner-a', id, { model: 'sonnet' }),
    refused('INVALID_PARAMS'),
  );
  await runTurn(manager, id, 'cmd-1');
  await assert.rejects(manager.setModel('owner-b', id, { model: 'sonnet' }), /not found|owned/i);

  writeFileSync(join(cwd, 'hold-turn'), '1');
  await manager.send('owner-a', id, 'cmd-busy', 'still running');
  await assert.rejects(
    manager.setModel('owner-a', id, { model: 'sonnet' }),
    refused('NATIVE_SESSION_BUSY'),
  );
  assert.equal(manager.inspect('owner-a', id).model, 'opus');
  rmSync(join(cwd, 'hold-turn'));
  await manager.close('owner-a', id);
  const resume = () =>
    manager.create('owner-a', { runner: 'claude', cwd, resumeSessionId: created.nativeSessionId });
  await resume();

  // Checked against a setting that another change replaced since.
  await assert.rejects(
    manager.setModel('owner-a', id, {
      effort: 'low',
      expected: { model: 'sonnet', effort: 'high' },
    }),
    refused('NATIVE_SESSION_BUSY'),
  );
  // The setting it already has leaves the runner alone.
  assert.equal((await manager.setModel('owner-a', id, { model: 'opus' })).state, 'idle');
  const changed = await manager.setModel('owner-a', id, {
    model: 'sonnet',
    expected: { model: 'opus', effort: 'high' },
  });
  assert.deepEqual([changed.state, changed.model, changed.effort], ['closed', 'sonnet', 'high']);
  const event = manager.read('owner-a', id).events.find(({ type }) => type === 'model.switched');
  assert.deepEqual(event?.data, {
    runner: 'claude',
    fromModel: 'opus',
    toModel: 'sonnet',
    fromEffort: 'high',
    toEffort: 'high',
  });

  const launched = () => {
    const last = readFileSync(join(cwd, 'argv-log.jsonl'), 'utf8').trim().split('\n').at(-1)!;
    const { args } = JSON.parse(last) as { args: string[] };
    const after = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
    return [after('--resume'), after('--model'), after('--effort')];
  };
  const resumed = await resume();
  assert.deepEqual(launched(), [created.nativeSessionId, 'sonnet', 'high']);
  assert.deepEqual([resumed.model, resumed.effort], ['sonnet', 'high']);

  // A host that restarted holds the closed session only as a summary, and still keeps the change.
  await manager.close('owner-a', resumed.id);
  const restarted = new NativeSessionManager(stateRoot);
  await restarted.setModel('owner-a', resumed.id, { effort: 'low' });
  const kept = new NativeSessionManager(stateRoot).inspect('owner-a', resumed.id);
  assert.deepEqual([kept.model, kept.effort], ['sonnet', 'low']);

  // Null is the runner's default, which passes no model.
  await manager.setModel('owner-a', resumed.id, { model: null });
  await resume();
  assert.equal(launched()[1], null);
});
