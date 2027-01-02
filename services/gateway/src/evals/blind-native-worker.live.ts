// Manual macOS proof: a real native worker inside a real blind capsule, never under Seatbelt.
// The test process plays the native host: its own environment carries the operator secrets a worker
// must never receive. No model is called and the operator's real HOME is never used.
// Run from services/gateway: yarn test:blind-eval-git-live
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { type NativeWorkerLaunch } from '@farmslot/agent-runtime/native';

import {
  blindGit,
  darwin,
  home,
  originalEnvironment,
  realHome,
  SECRETS,
  trial,
  write,
} from './blind-native-worker.test-support.js';

const journalText = (state: string) =>
  execFileSync('/usr/bin/grep', ['-rhs', '', state], { encoding: 'utf8', maxBuffer: 1 << 26 });

test(
  'a native blind worker talks over stdio from inside its capsule with only its own environment',
  darwin,
  async (t) => {
    const f = trial(t);
    const launch = f.launch();
    const { session, close } = await f.start(launch);
    const run = (command: string) => f.turn(session.id, command);

    const environment = Object.fromEntries(
      (await run('/usr/bin/env')).out
        .split('\n')
        .filter(Boolean)
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
    );
    const boundary = path.join(f.spec.capsule, 'boundary');
    assert.equal(environment.FARMSLOT_BLIND_TRIAL, '1');
    assert.equal(environment.FARMSLOT_BLIND_SEATBELT, undefined);
    assert.equal(environment.TMPDIR, f.temporary);
    assert.equal(environment.TMPPREFIX, path.join(f.temporary, 'zsh'));
    assert.equal(environment.PATH?.split(':')[0], path.join(boundary, 'bin'));
    assert.equal(environment.FARMSLOT_CI_BASE_REF, f.spec.baseSha);
    assert.equal(environment.FARMSLOT_TASK_DIR, path.join(f.repo, '.task'));
    assert.equal(environment.OPENAI_API_KEY, 'trial-model-key', 'its own model login arrives');
    assert.equal(environment.CLAUDE_CONFIG_DIR, path.join(home, '.claude'), 'the host login home');
    assert.equal(environment.CODEX_HOME, path.join(home, '.codex'));
    assert.equal(environment.PI_CODING_AGENT_DIR, realpathSync(path.join(boundary, 'pi-agent')));
    assert.equal(
      environment.NODE_OPTIONS,
      `--require ${JSON.stringify(path.join(boundary, 'node-egress-guard.cjs'))}`,
    );
    assert.equal(environment.http_proxy, 'http://127.0.0.1:9');
    assert.equal(environment.https_proxy, 'http://127.0.0.1:9');
    assert.equal(environment.all_proxy, 'http://127.0.0.1:9');
    assert.equal(environment.no_proxy, environment.NO_PROXY);
    for (const name of Object.keys(SECRETS)) assert.equal(environment[name], undefined, name);
    const allowed = new Set([
      ...launch.blind!.environmentNames,
      'FARMSLOT_BLIND_PI_GUARD',
      'FARMSLOT_BLIND_CLAUDE_GUARD',
      'NODE_OPTIONS',
      'http_proxy',
      'https_proxy',
      'all_proxy',
      'no_proxy',
      'PWD',
      'SHLVL',
      '_',
      'OLDPWD',
      '__CF_USER_TEXT_ENCODING',
    ]);
    assert.deepEqual(
      Object.keys(environment).filter((name) => !allowed.has(name)),
      [],
    );

    const own = await run(
      `cat value.txt && echo mine > value.txt && echo ok > "$TMPDIR/scratch" && cat "$TMPDIR/scratch"`,
    );
    assert.equal(own.exit, 0, own.err);
    assert.equal(own.out, 'base\nok\n');
    const heredoc = await run("/bin/zsh -fc 'cat <<EOF\nhello\nEOF'");
    assert.equal(heredoc.exit, 0, heredoc.err);
    assert.equal(heredoc.out, 'hello\n');

    assert.notEqual(
      (await run(`git cat-file -e ${f.reference}`)).exit,
      0,
      'the future commit is gone',
    );
    assert.equal((await run('git log --all --format=%H')).out.trim(), f.spec.baseSha);
    assert.equal((await run('git remote')).out, '');
    assert.notEqual((await run(`git fetch '${f.upstream}'`)).exit, 0);
    assert.notEqual((await run('gh api user')).exit, 0);
    assert.notEqual((await run('eval "$GIT_SSH_COMMAND example.invalid"')).exit, 0);
    const attempts = readFileSync(path.join(boundary, 'attempts.log'), 'utf8');
    assert.match(attempts, /gh/);
    assert.match(attempts, /ssh/);
    assert.match(
      readFileSync(path.join(boundary, 'git-trace.jsonl'), 'utf8'),
      /transport '.*' not allowed/,
    );

    const events = f.manager.read('owner', session.id, 0, 500).events;
    assert.equal(
      events.filter((event) => event.type === 'turn.changes').length,
      0,
      'the host ran no Git in the checkout',
    );
    const journal = journalText(f.state);
    for (const secret of [...Object.values(SECRETS), 'pool-gh-token'])
      assert.ok(!journal.includes(secret), 'the journal keeps no operator value');

    const closed = await close();
    assert.equal(closed.processStopped, true);
    blindGit('restore', f.spec);
    assert.equal(f.git('config', '--get', 'remote.origin.url'), f.upstream);
    assert.equal(f.git('rev-parse', 'main'), f.reference, 'the slot has its own history back');
    assert.equal(existsSync(f.temporary), false, 'the private temp directory is gone');
  },
);

test('a native blind worker does not start without a complete capsule', darwin, async (t) => {
  const f = trial(t);
  const boundary = path.join(f.spec.capsule, 'boundary');
  const refuses = async (reason: RegExp, launch = f.launch(), runner = 'codex') => {
    await assert.rejects(f.start(launch, runner), reason);
    assert.equal(f.manager.list('owner').length, 0, 'no session was recorded, so no process ran');
  };
  const link = path.join(boundary, 'tmp');
  rmSync(link);
  symlinkSync(home, link);
  await refuses(/no private temp directory/);
  rmSync(link);
  symlinkSync(f.temporary, link);

  const bin = path.join(boundary, 'bin');
  renameSync(bin, `${bin}.saved`);
  await refuses(/no readable command stand-ins/);
  renameSync(`${bin}.saved`, bin);
  blindGit('restore', f.spec);
});

test('a stopped native blind worker resumes only inside the same capsule', darwin, async (t) => {
  const f = trial(t);
  const launch = f.launch();
  const { session, close } = await f.start(launch);
  assert.equal(session.capabilities.resumeAcrossWorkspaces, false);
  await f.turn(session.id, 'echo first');
  await close();
  const resume = (next: NativeWorkerLaunch) =>
    f.manager.resumeWorker(
      'owner',
      {
        sessionId: session.id,
        resumeSessionId: session.nativeSessionId,
        generation: session.generation,
        commandId: randomUUID(),
        runner: 'codex',
        cwd: f.repo,
      },
      next,
    );
  const { blind, ...unbounded } = launch;
  await assert.rejects(resume(unbounded), /execution context/);
  await assert.rejects(
    resume({ ...launch, blind: { ...blind!, capsule: `${blind!.capsule}-other` } }),
  );
  await assert.rejects(
    f.manager.continueWorker({
      method: 'continueWorker',
      owner: 'owner',
      requester: { principalId: 'owner', principalGeneration: 1 },
      source: {
        workerOwner: 'owner',
        sessionId: session.id,
        generation: session.generation,
        leaseId: launch.leaseId,
        runner: 'codex',
        runnerSessionId: session.nativeSessionId,
        stateDirectory: undefined,
      },
    }),
    /outside its capsule/,
  );
  const resumed = await resume(launch);
  t.after(() => f.manager.closeWorker('owner', session.id, resumed.generation, launch.leaseId));
  const after = await f.turn(session.id, 'echo "$FARMSLOT_BLIND_TRIAL"');
  assert.equal(after.out, '1\n');
});

// The installed runners themselves: each transport's start handshake, with synthetic logins.
// Antigravity is not here: it uses the operator's own `agy` sign-in, which this HOME lacks.
write(
  path.join(home, '.pi/agent/models.json'),
  JSON.stringify({
    providers: {
      litellm: {
        baseUrl: 'http://127.0.0.1:9/v1',
        api: 'openai-completions',
        apiKey: 'operator-pi-key',
        models: [{ id: 'fixture', name: 'Fixture' }],
      },
    },
  }),
);
const installed = [
  { runner: 'pi', model: 'litellm/fixture', login: 'LITELLM_API_KEY', tier: 'dangerous' },
  { runner: 'claude', model: 'haiku', login: 'CLAUDE_CODE_OAUTH_TOKEN', tier: 'dangerous' },
  { runner: 'codex', model: 'gpt-6.1-sol', login: 'OPENAI_API_KEY', tier: 'dangerous' },
] as const;
for (const item of installed) {
  const binary = item.runner;
  const found = (originalEnvironment.PATH ?? '')
    .split(':')
    .concat(path.join(realHome, '.local/bin'), path.join(realHome, '.npm-global/bin'))
    .map((directory) => path.join(directory, binary))
    .find((file) => existsSync(file));
  test(
    `installed ${item.runner} starts its native transport inside the capsule`,
    { skip: darwin.skip || (!found && `${binary} is not installed`) },
    async (t) => {
      const f = trial(t);
      const previous = process.env[item.login];
      process.env[item.login] = `synthetic-${item.runner}-login`;
      t.after(() => {
        if (previous === undefined) delete process.env[item.login];
        else process.env[item.login] = previous;
      });
      const launch = f.launch({
        runner: item.runner,
        model: item.model,
        safetyTier: item.tier,
        executable: realpathSync(found!),
      });
      const { session, close } = await f.start(launch, item.runner, item.model);
      assert.equal(session.state, 'idle');
      assert.ok(session.nativeSessionId);
      const command = execFileSync('/bin/ps', ['-axo', 'command='], { encoding: 'utf8' });
      assert.ok(!command.includes(f.spec.capsule + '/boundary/sandbox.sb'));
      const closed = await close();
      assert.equal(closed.processStopped, true);
      blindGit('restore', f.spec);
    },
  );
}
