import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { NativeSessionManager, resolveNativeExecutable } from './manager.js';
import type { NativeWorkerLaunch } from './worker-launch.js';

const claudeFixture = `#!${process.execPath}
const fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('2.1.358 (Claude Code)'); process.exit(0); }
fs.appendFileSync('launches.jsonl', JSON.stringify(process.argv.slice(2)) + '\\n');
const args = process.argv.slice(2);
const at = Math.max(args.indexOf('--resume'), args.indexOf('--session-id'));
const session_id = args[at + 1];
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'control_request') send({ type: 'control_response', response: { request_id: m.request_id, subtype: 'success', response: {} } });
  if (m.type !== 'user') return;
  send({ ...m, session_id });
  send({ type: 'result', session_id, subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } });
});`;

/** A runner installed by `npm install -g`: a link in `bin` to the package's own file. */
function npmInstalled(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'runner-replacement-')));
  const stops: (() => unknown)[] = [];
  t.after(async () => {
    for (const stop of stops) await stop();
    rmSync(root, { recursive: true, force: true });
  });
  const bin = join(root, 'bin');
  const packageFile = join(root, 'claude.exe');
  const command = join(bin, 'claude');
  const retired = join(bin, '.claude-vlhAMv5s');
  mkdirSync(bin);
  writeFileSync(packageFile, claudeFixture, { mode: 0o700 });
  symlinkSync(packageFile, command);
  return {
    root,
    stops,
    bin,
    command,
    // The order npm 11 replaces a global package in, each step visible to a concurrent launch.
    retire: () => renameSync(command, retired),
    linkStub: () => {
      writeFileSync(packageFile, '#!/bin/sh\necho "native binary not installed" >&2\nexit 1\n');
      symlinkSync(packageFile, command);
    },
    finish: (version = '2.1.358') => {
      writeFileSync(packageFile, claudeFixture.replace('2.1.358', version));
      rmSync(retired);
    },
  };
}

const guard = '/capsule/boundary/claude-tmp-guard.mjs';

/** A finished blind reviewer whose lease the next round holds, and that round's resume. */
async function retainedReviewer(runner: ReturnType<typeof npmInstalled>) {
  const cwd = join(runner.root, 'repo');
  mkdirSync(cwd);
  const manager = new NativeSessionManager(join(runner.root, 'state'));
  const sessionId = randomUUID();
  runner.stops.push(() => manager.close('owner', sessionId));
  const launch: NativeWorkerLaunch = {
    leaseId: randomUUID(),
    executable: runner.command,
    safetyTier: 'dangerous',
    reviewerEnvironmentKeys: ['FARMSLOT_BLIND_TRIAL'],
    environment: { set: { FARMSLOT_BLIND_CLAUDE_GUARD: guard }, unset: [] },
  };
  const params = { sessionId, runner: 'claude' as const, cwd };
  const first = await manager.ensure('owner', params, launch);
  await manager.cancelWorker('owner', sessionId, launch.leaseId, first.generation);
  const successor = { ...launch, leaseId: randomUUID() };
  manager.transferWorker('owner', sessionId, first.generation, launch.leaseId, successor);
  const resume = () =>
    manager.resumeWorker(
      'owner',
      {
        ...params,
        generation: first.generation,
        commandId: randomUUID(),
        resumeSessionId: first.nativeSessionId,
      },
      successor,
    );
  return { cwd, first, resume };
}

test('a retained blind reviewer resumes while npm is replacing its runner', async (t) => {
  const runner = npmInstalled(t);
  const { cwd, first, resume } = await retainedReviewer(runner);
  // Run 55c01f46: round 2 resumed inside this window, failed, and lost its conversation.
  runner.retire();
  const steps = [setTimeout(runner.linkStub, 300), setTimeout(() => runner.finish(), 600)];
  runner.stops.push(() => steps.forEach(clearTimeout));
  const resumed = await resume();
  assert.equal(resumed.nativeSessionId, first.nativeSessionId);
  assert.notEqual(resumed.generation, first.generation);
  const launches = readFileSync(join(cwd, 'launches.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as string[]);
  assert.equal(launches.length, 2);
  assert.equal(launches[1]![launches[1]!.indexOf('--resume') + 1], first.nativeSessionId);
  for (const argv of launches)
    assert.ok(
      argv[argv.indexOf('--settings') + 1]?.includes(guard),
      'the reviewer keeps its /tmp guard',
    );
});

test('a retained reviewer still refuses a runner whose version changed', async (t) => {
  const runner = npmInstalled(t);
  const { resume } = await retainedReviewer(runner);
  runner.retire();
  runner.linkStub();
  runner.finish('2.1.359');
  await assert.rejects(resume(), /must preserve the resolved runner binary/);
});

test('a PATH lookup waits for the replaced runner instead of taking a later copy', async (t) => {
  const runner = npmInstalled(t);
  const later = join(runner.root, 'later');
  mkdirSync(later);
  writeFileSync(join(later, 'claude'), claudeFixture.replace('2.1.358', '2.0.1'), { mode: 0o700 });
  runner.retire();
  const steps = [setTimeout(runner.linkStub, 100), setTimeout(() => runner.finish('2.1.359'), 200)];
  runner.stops.push(() => steps.forEach(clearTimeout));
  const resolved = await resolveNativeExecutable('claude', runner.root, {
    ...process.env,
    PATH: [runner.bin, later].join(delimiter),
  });
  assert.equal(resolved.version, '2.1.359 (Claude Code)');
});

test('a runner no npm update is replacing still fails at once', async (t) => {
  const runner = npmInstalled(t);
  rmSync(runner.command);
  const started = Date.now();
  await assert.rejects(
    resolveNativeExecutable(runner.command, runner.root),
    /Install and log into the native .* runner first/,
  );
  runner.linkStub();
  await assert.rejects(
    resolveNativeExecutable(runner.command, runner.root),
    /native binary not installed/,
  );
  assert.ok(Date.now() - started < 1000);
});
