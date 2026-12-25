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
import test from 'node:test';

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

test('switchProfile bridges Claude JSONL, enforces turn/owner/privacy guards, emits account.switched, and passes --allow-account-switch on resume', async (t) => {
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
  let sessionId: string | undefined;
  t.after(async () => {
    if (sessionId) await manager.close('owner-a', sessionId).catch(() => {});
    for (const [key, val] of Object.entries(prevEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    rmSync(root, { recursive: true, force: true });
  });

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
  sessionId = created.id;

  // Run one turn so a transcript JSONL exists in personal's CLAUDE_CONFIG_DIR.
  await manager.send('owner-a', sessionId, 'cmd-1', 'hello');
  const deadline = Date.now() + 3000;
  while (
    manager.read('owner-a', sessionId).commands.find((c) => c.commandId === 'cmd-1')?.state !==
    'completed'
  ) {
    assert.ok(Date.now() < deadline, 'first turn completes');
    await new Promise((r) => setTimeout(r, 10));
  }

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
