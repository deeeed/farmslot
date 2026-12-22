// Manual macOS proof: a real native worker inside a real blind capsule under /usr/bin/sandbox-exec.
// The test process plays the native host: its own environment carries the operator secrets a worker
// must never receive. No model is called and the operator's real HOME is never used.
// Run from services/gateway: yarn test:blind-eval-git-live
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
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
  temporaryRoots,
  trial,
  write,
} from './blind-native-worker.test-support.js';

const journalText = (state: string) =>
  execFileSync('/usr/bin/grep', ['-rhs', '', state], { encoding: 'utf8', maxBuffer: 1 << 26 });

test(
  'a native blind worker talks over stdio from inside its capsule and reads nothing outside it',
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
    assert.equal(environment.FARMSLOT_BLIND_SEATBELT, '1');
    assert.equal(environment.TMPDIR, f.temporary);
    assert.equal(environment.TMPPREFIX, path.join(f.temporary, 'zsh'));
    assert.equal(environment.PATH?.split(':')[0], path.join(boundary, 'bin'));
    assert.equal(environment.FARMSLOT_CI_BASE_REF, f.spec.baseSha);
    assert.equal(environment.FARMSLOT_TASK_DIR, path.join(f.repo, '.task'));
    assert.equal(environment.OPENAI_API_KEY, 'trial-model-key', 'its own model login arrives');
    assert.notEqual(environment.CLAUDE_CONFIG_DIR, path.join(home, '.claude'));
    assert.equal(environment.CODEX_HOME, undefined, 'the host runner home does not arrive');
    for (const name of Object.keys(SECRETS)) assert.equal(environment[name], undefined, name);
    const allowed = new Set([
      ...launch.blind!.environmentNames,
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

    // Every operator store gets a readable file, so a refusal is the sandbox's, not a missing path.
    const hostTmp = mkdtempSync('/private/tmp/lane-host-');
    temporaryRoots.add(hostTmp);
    const denied = {
      sibling: path.join(f.sibling, 'answer.txt'),
      ssh: path.join(home, '.ssh/id_ed25519'),
      claude: path.join(home, '.claude/projects/session.jsonl'),
      codex: path.join(home, '.codex/auth.json'),
      gemini: path.join(home, '.gemini/antigravity-cli/history.jsonl'),
      gh: path.join(home, '.config/gh/hosts.yml'),
      runs: path.join(f.root, 'farm/.runs/reference.json'),
      nativeStore: path.join(f.state, 'probe'),
      hostTmp: path.join(hostTmp, 'answer.txt'),
      otherTrial: path.join(f.root, '.farmslot-blind-evals/slot/other-run/state.json'),
      otherSlotRuntime: path.join(f.root, '.farmslot-runtime/sibling/.agent/session.jsonl'),
      journal: path.join(f.spec.capsule, 'state.json'),
      profile: path.join(boundary, 'sandbox.sb'),
    };
    for (const [name, file] of Object.entries(denied)) {
      if (!existsSync(file)) write(file, 'reference answer\n');
      assert.ok(readFileSync(file, 'utf8'), `${name} is readable outside the capsule`);
      const read = await run(`/bin/cat '${file}'`);
      assert.notEqual(read.exit, 0, `${name} is denied`);
      assert.match(read.err, /Operation not permitted/, name);
      assert.equal(read.out, '', name);
    }
    for (const name of ['nativeStore', 'runs', 'hostTmp', 'journal', 'profile', 'claude'] as const)
      assert.notEqual((await run(`echo x > '${denied[name]}'`)).exit, 0, `${name} is read-only`);
    assert.notEqual((await run('/bin/ls /private/tmp')).exit, 0);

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
    assert.notEqual((await run('/usr/bin/ssh -V')).exit, 0);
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
  const profile = path.join(boundary, 'sandbox.sb');
  const saved = `${profile}.saved`;
  const refuses = async (reason: RegExp, launch = f.launch(), runner = 'codex') => {
    await assert.rejects(f.start(launch, runner), reason);
    assert.equal(f.manager.list('owner').length, 0, 'no session was recorded, so no process ran');
  };
  renameSync(profile, saved);
  await refuses(/no readable sandbox profile/);
  symlinkSync(saved, profile);
  await refuses(/not a regular file/);
  rmSync(profile);
  write(profile, '(version 1)(allow default)');
  await refuses(/prepared by an earlier Farmslot/);
  write(profile, 'not a profile');
  await refuses(/rejected its capsule sandbox profile/);
  rmSync(profile);
  renameSync(saved, profile);

  const link = path.join(boundary, 'tmp');
  rmSync(link);
  symlinkSync(home, link);
  await refuses(/no private temp directory/);
  rmSync(link);
  symlinkSync(f.temporary, link);

  await refuses(
    /applies its own sandbox in the full-auto tier/,
    f.launch({ safetyTier: 'full-auto' }),
  );
  delete process.env.ANTHROPIC_API_KEY;
  t.after(() => (process.env.ANTHROPIC_API_KEY = SECRETS.ANTHROPIC_API_KEY));
  await refuses(
    /Set one of CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY/,
    f.launch({ runner: 'claude', model: 'opus' }),
    'claude',
  );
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
    resume({ ...launch, blind: { ...blind!, seatbelt: false } }),
    /execution context/,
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
  const after = await f.turn(session.id, 'echo "$FARMSLOT_BLIND_SEATBELT"; /bin/ls /private/tmp');
  assert.equal(after.out, '1\n');
  assert.notEqual(after.exit, 0, 'the resumed process is sandboxed too');
});

// The installed runners themselves: each transport's start handshake, with synthetic logins.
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
  {
    runner: 'antigravity',
    binary: 'agy',
    model: undefined,
    login: 'GEMINI_API_KEY',
    tier: 'dangerous',
  },
] as const;
for (const item of installed) {
  const binary = 'binary' in item ? item.binary : item.runner;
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
      if (item.runner === 'claude')
        assert.deepEqual(
          blindGit('claude-ready', {
            ...f.spec,
            authEnvironment: [item.login],
            loginAtLaunch: true,
          }),
          { status: 'ready' },
          'readiness needs no pane; the host checks the login',
        );
      const launch = f.launch({
        runner: item.runner,
        model: item.model ?? 'unknown',
        safetyTier: item.tier,
        executable: realpathSync(found!),
      });
      const { session, close } = await f.start(launch, item.runner, item.model);
      assert.equal(session.state, 'idle');
      assert.ok(session.nativeSessionId);
      const command = execFileSync('/bin/ps', ['-axo', 'command='], { encoding: 'utf8' });
      assert.ok(
        command.includes(`/usr/bin/sandbox-exec -f ${f.spec.capsule}/boundary/sandbox.sb`),
        'the runner is a child of sandbox-exec with this capsule profile',
      );
      const closed = await close();
      assert.equal(closed.processStopped, true);
      blindGit('restore', f.spec);
    },
  );
}
