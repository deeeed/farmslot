import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { type BlindGitSpec, buildBlindGitCommand, withTrialBrowserLock } from './blind-git.js';
import { inPaneEnvironment } from './blind-runner-ready.js';

const LOGIN_NAMES = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'];
const FAKE_KEY = 'FAKE_SECRET-api-key-0123456789-abcdefghij';
const darwin = { skip: process.platform !== 'darwin' && 'needs macOS sandbox-exec' };
const gitEnv = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'blind-claude-home-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'ws/product');
  const capsule = path.join(root, 'capsules/run-1');
  mkdirSync(home);
  mkdirSync(repo, { recursive: true });
  mkdirSync(path.join(capsule, 'boundary'), { recursive: true });
  const spec: BlindGitSpec = {
    slotId: 'fixture-slot',
    slotEpoch: 1,
    repo,
    capsule,
    runId: 'run-1',
    branch: 'feat/eval-fixture',
    baseSha: 'a'.repeat(40),
    referenceCommits: [],
    authEnvironment: LOGIN_NAMES,
  };
  const ready = (env: Record<string, string> = {}) =>
    spawnSync('bash', ['-c', buildBlindGitCommand('claude-ready', spec)], {
      env: { PATH: process.env.PATH, HOME: home, ...env },
      encoding: 'utf8',
      timeout: 4_500,
    });
  const claude = path.join(root, 'ws/.farmslot-runtime/product/.blind-claude/run-1');
  writeFileSync(
    path.join(capsule, 'boundary/sandbox.sb'),
    `(version 1)(allow default)(deny file-read* (subpath ${JSON.stringify(path.dirname(claude))}))`,
  );
  const json = (name: string) => JSON.parse(readFileSync(path.join(claude, name), 'utf8'));
  return { root, home, repo, capsule, claude, spec, ready, json };
}

test('a blind Claude home answers every startup question and holds no login', (t) => {
  const { repo, capsule, claude, ready, json } = fixture(t);
  const result = ready({ ANTHROPIC_API_KEY: FAKE_KEY });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /FAKE_SECRET|abcdefghij/u);
  assert.equal(realpathSync(path.join(capsule, 'boundary/claude-config')), claude);
  assert.equal(statSync(claude).mode & 0o777, 0o700);
  assert.deepEqual(json('settings.json'), { skipDangerousModePermissionPrompt: true });
  const config = json('.claude.json');
  assert.equal(config.hasCompletedOnboarding, true);
  assert.equal(config.bypassPermissionsModeAccepted, true);
  assert.equal(config.projects[repo].hasTrustDialogAccepted, true);
  // Claude's own record of an approved key: its last 20 characters, never the key.
  assert.deepEqual(config.customApiKeyResponses, { rejected: [], approved: [FAKE_KEY.slice(-20)] });
  for (const name of readdirSync(claude)) {
    assert.equal(statSync(path.join(claude, name)).mode & 0o777, 0o600, name);
    assert.ok(!readFileSync(path.join(claude, name), 'utf8').includes(FAKE_KEY), name);
  }
});

test('a retained blind Claude home keeps what Claude and the hook installer wrote', (t) => {
  const { repo, claude, ready, json } = fixture(t);
  assert.equal(ready({ CLAUDE_CODE_OAUTH_TOKEN: 'FAKE_SECRET-token' }).status, 0);
  assert.equal(json('.claude.json').customApiKeyResponses, undefined);
  writeFileSync(path.join(claude, 'settings.json'), JSON.stringify({ hooks: { Stop: [] } }));
  writeFileSync(
    path.join(claude, '.claude.json'),
    JSON.stringify({ numStartups: 3, projects: { [repo]: { lastCost: 1 }, '/other': {} } }),
  );
  assert.equal(ready({ CLAUDE_CODE_OAUTH_TOKEN: 'FAKE_SECRET-token' }).status, 0);
  assert.deepEqual(json('settings.json'), {
    hooks: { Stop: [] },
    skipDangerousModePermissionPrompt: true,
  });
  const config = json('.claude.json');
  assert.equal(config.numStartups, 3);
  assert.deepEqual(config.projects, {
    [repo]: { lastCost: 1, hasTrustDialogAccepted: true },
    '/other': {},
  });
});

test('a blind Claude home never reads or writes through a link the worker planted', (t) => {
  const { root, claude, ready, json } = fixture(t);
  const login = { CLAUDE_CODE_OAUTH_TOKEN: 'FAKE_SECRET-token' };
  assert.equal(ready(login).status, 0);
  const outside = path.join(root, 'outside.json');
  writeFileSync(outside, '{"outside":true}');
  rmSync(path.join(claude, 'settings.json'));
  symlinkSync(outside, path.join(claude, 'settings.json'));
  assert.equal(ready(login).status, 0);
  assert.equal(readFileSync(outside, 'utf8'), '{"outside":true}');
  assert.ok(lstatSync(path.join(claude, 'settings.json')).isFile());
  assert.deepEqual(json('settings.json'), { skipDangerousModePermissionPrompt: true });

  const elsewhere = path.join(root, 'elsewhere');
  mkdirSync(elsewhere);
  rmSync(claude, { recursive: true });
  symlinkSync(elsewhere, claude);
  const planted = ready(login);
  assert.notEqual(planted.status, 0);
  assert.match(planted.stderr, /Claude home is not a private directory/u);
  assert.deepEqual(readdirSync(elsewhere), []);
});

test('a blind Claude launch without a login is refused by name before it starts', (t) => {
  const { home, ready } = fixture(t);
  const unusable: Array<Record<string, string>> = [
    {},
    { ANTHROPIC_API_KEY: '  ' },
    { ANTHROPIC_AUTH_TOKEN: 'other' },
  ];
  for (const env of unusable) {
    const result = ready(env);
    assert.notEqual(result.status, 0);
    const reason = result.stderr.trim().split('\n').at(-1)!;
    assert.match(reason, /^RuntimeError: Blind Claude trial has no login: /u);
    for (const name of LOGIN_NAMES) assert.ok(reason.includes(name), reason);
  }
  // The operator's own home never serves as the login, even when configured explicitly.
  mkdirSync(path.join(home, '.claude'));
  writeFileSync(path.join(home, '.claude/.credentials.json'), '{}');
  const denied = ready({
    CLAUDE_CONFIG_DIR: '~/.claude',
    CLAUDE_CODE_OAUTH_TOKEN: 'FAKE_SECRET-token',
  });
  assert.notEqual(denied.status, 0);
  assert.match(denied.stderr, /CLAUDE_CONFIG_DIR .* is inside a store the blind sandbox denies/u);
});

test('a configured Claude home serves as it is only when complete', darwin, (t) => {
  const { root, home, capsule, ready } = fixture(t);
  // A configured home outside the denied stores may hold the login itself. It is never written,
  // so one that would still ask about bypass mode is refused too.
  const configured = path.join(root, 'pool-claude-home');
  const stored = (name: string, value: object) =>
    writeFileSync(path.join(configured, name), JSON.stringify(value));
  mkdirSync(configured);
  stored('.credentials.json', { claudeAiOauth: { accessToken: 'FAKE_SECRET-stored' } });
  const asks = ready({ CLAUDE_CONFIG_DIR: configured });
  assert.match(asks.stderr, /has not accepted bypass mode/u);
  stored('settings.json', { skipDangerousModePermissionPrompt: true });
  const accepted = ready({ CLAUDE_CONFIG_DIR: configured });
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.doesNotMatch(`${asks.stderr}${accepted.stdout}${accepted.stderr}`, /FAKE_SECRET/u);
  for (const accessToken of ['', '  ', 7, undefined]) {
    stored('.credentials.json', { claudeAiOauth: { accessToken } });
    assert.match(ready({ CLAUDE_CONFIG_DIR: configured }).stderr, /has no login/u);
  }
  // What the sandbox keeps from the worker does not count, login or answer, whatever denies it.
  mkdirSync(path.join(home, '.claude'));
  writeFileSync(
    path.join(home, '.claude/settings.json'),
    '{"skipDangerousModePermissionPrompt":true}',
  );
  rmSync(path.join(configured, 'settings.json'));
  symlinkSync(path.join(home, '.claude/settings.json'), path.join(configured, 'settings.json'));
  stored('.credentials.json', { claudeAiOauth: { accessToken: 'FAKE_SECRET-stored' } });
  const profile = path.join(capsule, 'boundary/sandbox.sb');
  const deny = (target: string) => {
    const text = readFileSync(profile, 'utf8');
    writeFileSync(profile, `${text}(deny file-read* (subpath ${JSON.stringify(target)}))`);
  };
  assert.equal(ready({ CLAUDE_CONFIG_DIR: configured }).status, 0);
  deny(path.join(home, '.claude'));
  assert.match(ready({ CLAUDE_CONFIG_DIR: configured }).stderr, /has not accepted bypass mode/u);
  rmSync(path.join(configured, 'settings.json'));
  stored('settings.json', { skipDangerousModePermissionPrompt: true });
  stored('.credentials.json', { claudeAiOauth: { accessToken: 'FAKE_SECRET-stored' } });
  deny(path.join(configured, '.credentials.json'));
  assert.match(ready({ CLAUDE_CONFIG_DIR: configured }).stderr, /has no login/u);
  assert.deepEqual(readdirSync(configured).sort(), ['.credentials.json', 'settings.json']);
});

test('a retained sandbox from before trial homes were denied does not launch', (t) => {
  const { capsule, ready } = fixture(t);
  writeFileSync(path.join(capsule, 'boundary/sandbox.sb'), '(version 1)(allow default)');
  const result = ready({ CLAUDE_CODE_OAUTH_TOKEN: 'FAKE_SECRET-token' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /prepared by an earlier Farmslot/u);
});

const tmuxSandbox = process.env.FARMSLOT_TMUX_SANDBOX;

test(
  'the login check reads the session a pane launches in, over the tmux server',
  { skip: !tmuxSandbox && 'run with the private tmux test environment' },
  (t) => {
    const home = mkdtempSync('/tmp/bch-');
    const env = { PATH: process.env.PATH, HOME: home, TMUX_TMPDIR: process.env.TMUX_TMPDIR };
    const tmux = (...args: string[]) =>
      spawnSync('tmux', ['-S', tmuxSandbox!, '-f', '/dev/null', ...args], {
        env,
        encoding: 'utf8',
      });
    // The run's other tests share this server: names are this process's, and go with it.
    const session = `pane-env-${process.pid}`;
    const [shared, overridden, removed] = ['SHARED', 'OVERRIDDEN', 'REMOVED'].map(
      (name) => `PANE_ENV_${name}_${process.pid}`,
    ) as [string, string, string];
    const names = [shared, overridden, removed];
    t.after(() => {
      for (const name of names) tmux('set-environment', '-gu', name);
      tmux('kill-session', '-t', `=${session}`);
      rmSync(home, { recursive: true, force: true });
    });
    const set = (...args: string[]) => {
      const result = tmux(...args);
      assert.equal(result.status, 0, result.stderr);
    };
    set('new-session', '-d', '-s', session, 'exec sleep 60');
    for (const name of names) set('set-environment', '-g', name, 'server');
    set('set-environment', '-t', session, overridden, 'session');
    set('set-environment', '-t', session, '-r', removed);
    const read = (command: string, target: string, extra: Record<string, string> = {}) =>
      spawnSync('bash', ['-c', inPaneEnvironment(command, names, target)], {
        env: { ...env, ...extra },
        encoding: 'utf8',
      }).stdout.trim();
    const values = `echo "$${shared},$${overridden},$${removed}"`;
    assert.equal(read(values, session), 'server,session,');
    assert.equal(read(values, 'not-started-yet'), 'server,server,server');
    // Startup files see a tmux pane, also before the slot has its session.
    assert.match(read('echo "$TMUX $TMUX_PANE"', session), /^\S+\/default,\d+,0 %\d+$/u);
    assert.notEqual(read('echo "$TMUX"', 'not-started-yet'), '');

    // After a reboot there is no server either: the pane will start in the user's shell.
    const shell = path.join(home, 'user-shell');
    const startup = `export ${shared}=from-startup-file`;
    writeFileSync(shell, `#!/bin/sh\n${startup}\nexec /bin/sh "$@"\n`, { mode: 0o755 });
    const rebooted = read(`echo "$${shared}"`, session, { SHELL: shell, TMUX_TMPDIR: home });
    assert.equal(rebooted, 'from-startup-file');
  },
);

test('every blind Git command fits in one Linux argument', (t) => {
  const { spec } = fixture(t);
  // 128 KiB is the kernel's limit; the rest is room for a real slot's paths and siblings.
  for (const command of [
    buildBlindGitCommand('boundary', spec),
    withTrialBrowserLock('true', '/c'),
  ])
    assert.ok(Buffer.byteLength(command) < 96 * 1024, `${Buffer.byteLength(command)} bytes`);
});

for (const [name, commit, drop, kept] of [
  ['unprompted', false, true, false],
  ['prompted', false, false, true],
  ['ahead of its base', true, true, true],
  ['checked out in another worktree', false, true, true],
  ['made again after the first restore', false, true, true],
  ['locked during the first restore', false, true, false],
] as const)
  test(`restoring a trial branch that is ${name} ${kept ? 'keeps' : 'drops'} it`, (t) => {
    const { capsule, repo } = fixture(t);
    rmSync(capsule, { recursive: true });
    const env = { PATH: process.env.PATH, HOME: path.join(repo, '../home'), ...gitEnv };
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    writeFileSync(path.join(repo, 'value.txt'), 'base\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('branch', 'feat/eval-earlier-run');
    const spec: BlindGitSpec = {
      slotId: 'fixture-slot',
      slotEpoch: 1,
      repo,
      capsule,
      runId: 'run-1',
      branch: 'feat/eval-fixture',
      baseSha: git('rev-parse', 'HEAD'),
      referenceCommits: [],
      dropTrialBranch: drop,
    };
    const run = (action: 'isolate' | 'restore') =>
      execFileSync('bash', ['-c', buildBlindGitCommand(action, spec)], { env, timeout: 30_000 });
    run('isolate');
    if (commit) {
      writeFileSync(path.join(repo, 'value.txt'), 'worker\n');
      git('commit', '-qam', 'worker');
    }
    if (name === 'locked during the first restore') {
      // Only a deletion takes this lock.
      writeFileSync(path.join(capsule, 'original.entry/packed-refs.lock'), '');
      assert.throws(() => run('restore'), /packed-refs/u);
      rmSync(path.join(repo, '.git/packed-refs.lock'));
    }
    run('restore');
    if (name === 'made again after the first restore') git('branch', spec.branch, 'main');
    if (name === 'checked out in another worktree') {
      // As if the drop were still due, with the name in use elsewhere.
      const journal = path.join(capsule, 'state.json');
      const { trialBranchSettled, ...state } = JSON.parse(readFileSync(journal, 'utf8'));
      assert.equal(trialBranchSettled, true);
      writeFileSync(journal, JSON.stringify(state));
      git('worktree', 'add', '-q', '-b', 'feat/eval-fixture', path.join(repo, '../other'), 'main');
      run('restore');
    }
    const branches = git('for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n');
    assert.deepEqual(
      branches,
      [...(kept ? ['feat/eval-fixture'] : []), 'feat/eval-earlier-run', 'main'].sort(),
      name,
    );
    assert.equal(git('status', '--porcelain'), '', name);
    // A second restore of the same trial changes nothing.
    run('restore');
    assert.equal(
      git('for-each-ref', '--format=%(refname:short)', 'refs/heads'),
      branches.join('\n'),
    );
  });
