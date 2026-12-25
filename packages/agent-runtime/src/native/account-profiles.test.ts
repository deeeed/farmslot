import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  addNativeProfile,
  assertNativeProfileCurrent,
  inspectNativeProfile,
  listNativeProfiles,
  nativeProfileEnvironment,
  providerAccountsConfigPath,
  removeNativeProfile,
  requireNativeProfile,
  sampleActiveProfiles,
} from './account-profiles.js';
import { decodeRequest } from './ipc.js';
import { nativeRunnerDefinitions } from './registry.js';

test('the default Claude directory retains its native credential store while custom profiles stay explicit', async () => {
  const home = mkdtempSync(join(tmpdir(), 'native-claude-default-'));
  try {
    const directory = join(home, 'native-config');
    mkdirSync(directory);
    symlinkSync(directory, join(home, '.claude'));
    const profile = await addNativeProfile(
      { profileId: 'default', runner: 'claude', directory: join(home, '.claude') },
      home,
    );
    const base = {
      HOME: home,
      CLAUDE_CONFIG_DIR: '/other/config',
      CLAUDE_SECURESTORAGE_CONFIG_DIR: '/other/storage',
      CLAUDE_CODE_OAUTH_TOKEN: 'override',
    };
    const env = nativeProfileEnvironment(profile, base);
    assert.equal(env.HOME, home);
    assert.equal(env.CLAUDE_CONFIG_DIR, undefined);
    assert.equal(env.CLAUDE_SECURESTORAGE_CONFIG_DIR, undefined);
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    const custom = await addNativeProfile({ profileId: 'custom', runner: 'claude' }, home);
    const customEnv = nativeProfileEnvironment(custom, base);
    assert.equal(customEnv.CLAUDE_CONFIG_DIR, custom.directory);
    assert.equal(customEnv.CLAUDE_SECURESTORAGE_CONFIG_DIR, custom.directory);
    const otherHome = nativeProfileEnvironment(profile, {
      ...base,
      HOME: join(home, 'other-home'),
    });
    assert.equal(
      otherHome.CLAUDE_CONFIG_DIR,
      profile.directory,
      'A different HOME must not redirect the chosen directory',
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a runner's standard directory is the node's own login and cannot be registered", async () => {
  const home = mkdtempSync(join(tmpdir(), 'native-standard-'));
  try {
    const refused = { message: "This is the node's own login; no profile is needed" };
    const env = { HOME: home };
    mkdirSync(join(home, 'claude-config'));
    symlinkSync(join(home, 'claude-config'), join(home, '.claude'));
    for (const directory of ['~/.claude', join(home, '.claude'), join(home, 'claude-config')])
      await assert.rejects(
        addNativeProfile({ profileId: 'own', runner: 'claude', directory }, home, env),
        refused,
      );
    for (const [runner, directory] of [
      ['codex', '~/.codex'],
      ['cursor', home],
      ['grok', '~/.grok'],
      ['opencode', '~/.local/share'],
      ['pi', '~/.pi/agent'],
    ])
      await assert.rejects(
        addNativeProfile({ profileId: 'own', runner, directory }, home, env),
        refused,
      );
    // A registration made before this rule is refused rather than returned again.
    const legacy = { profileId: 'legacy', runner: 'claude', directory: join(home, '.claude') };
    await addNativeProfile(legacy, home, { HOME: join(home, 'elsewhere') });
    await assert.rejects(addNativeProfile(legacy, home, env), refused);
    // The standard directory is the one a session without a profile uses.
    const codexEnv = { HOME: home, CODEX_HOME: join(home, 'codex-home') };
    await assert.rejects(
      addNativeProfile(
        { profileId: 'own', runner: 'codex', directory: join(home, 'codex-home') },
        home,
        codexEnv,
      ),
      refused,
    );
    await assert.rejects(
      addNativeProfile(
        { profileId: 'own', runner: 'pi', directory: join(home, 'pi-agent') },
        home,
        {
          HOME: home,
          PI_CODING_AGENT_DIR: join(home, 'pi-agent'),
        },
      ),
      refused,
    );
    const extra = await addNativeProfile(
      { profileId: 'extra', runner: 'codex', directory: '~/.codex' },
      home,
      codexEnv,
    );
    // Codex ignores an empty CODEX_HOME, so ~/.codex is its own login then.
    await assert.rejects(
      addNativeProfile({ profileId: 'own', runner: 'codex', directory: '~/.codex' }, home, {
        HOME: home,
        CODEX_HOME: '',
      }),
      refused,
    );
    assert.equal(extra.directory, join(realpathSync(home), '.codex'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('named profiles preserve existing account settings and bind distinct native directories', async () => {
  const home = mkdtempSync(join(tmpdir(), 'native-profiles-'));
  try {
    const existing = {
      version: 1,
      accounts: { old: { provider: 'codex', authPath: '/old/auth.json' } },
      slotBindings: { slot: 'old' },
    };
    writeFileSync(providerAccountsConfigPath(home), JSON.stringify(existing));
    const a = await addNativeProfile({ profileId: 'a', runner: 'claude' }, home);
    const b = await addNativeProfile({ profileId: 'b', runner: 'claude' }, home);
    assert.notEqual(a.directory, b.directory);
    assert.notEqual(a.accountContextId, b.accountContextId);
    assert.deepEqual(await addNativeProfile({ profileId: 'a', runner: 'claude' }, home), a);
    const persisted = JSON.parse(readFileSync(providerAccountsConfigPath(home), 'utf8'));
    assert.deepEqual(persisted.accounts, existing.accounts);
    assert.deepEqual(persisted.slotBindings, existing.slotBindings);
    const env = nativeProfileEnvironment(a, {
      PATH: '/bin',
      ANTHROPIC_API_KEY: 'sentinel',
      SERVICE_PORT: '1234',
    });
    assert.equal(env.CLAUDE_CONFIG_DIR, a.directory);
    assert.equal(env.CLAUDE_SECURESTORAGE_CONFIG_DIR, a.directory);
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.SERVICE_PORT, '1234');
    const rejected = join(home, 'rejected');
    await assert.rejects(
      addNativeProfile({ profileId: 'a', runner: 'claude', directory: rejected }, home),
    );
    assert.equal(existsSync(rejected), false);
    await assert.rejects(
      addNativeProfile({ profileId: 'alias', runner: 'claude', directory: a.directory }, home),
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('retirement blocks reuse until cleanup succeeds and a reused label gets a new account binding', async () => {
  const home = mkdtempSync(join(tmpdir(), 'native-profile-retirement-'));
  try {
    const a = await addNativeProfile({ profileId: 'a', runner: 'codex' }, home);
    await assert.rejects(
      removeNativeProfile(
        a.id,
        a.accountContextId,
        async () => {
          assert.throws(() => requireNativeProfile(a.id, 'codex', home), /unavailable/);
          throw new Error('cleanup-unconfirmed');
        },
        home,
      ),
      /cleanup-unconfirmed/,
    );
    assert.equal(listNativeProfiles(home)[0].state, 'retiring');
    await assert.rejects(addNativeProfile({ profileId: 'a', runner: 'codex' }, home));
    await removeNativeProfile(a.id, a.accountContextId, async () => {}, home);
    assert.equal(existsSync(a.directory), true, 'Native-owned credentials/data are not deleted');
    const b = await addNativeProfile({ profileId: 'a', runner: 'codex' }, home);
    assert.notEqual(b.accountContextId, a.accountContextId);
    assert.throws(() => assertNativeProfileCurrent(a, home), /changed/);
    await assert.rejects(
      removeNativeProfile(a.id, a.accountContextId, async () => {}, home),
      /changed/,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('reserved native creation keeps profile selection through IPC', () => {
  const request = decodeRequest({
    method: 'ensure',
    owner: 'owner',
    params: {
      runner: 'codex',
      cwd: '/workspace',
      sessionId: 'fbb8f455-33ba-4e7f-9600-4eea85b9fda6',
      profileId: 'work',
    },
  });
  assert.equal(request.method, 'ensure');
  assert.equal('params' in request && request.params.profileId, 'work');
});

test('Codex profiles strip ambient proxy/API keys and materialize authOverlay shadow home', async () => {
  const home = mkdtempSync(join(tmpdir(), 'native-codex-provider-'));
  try {
    const sharedCodex = join(home, '.codex');
    mkdirSync(sharedCodex, { recursive: true });
    writeFileSync(join(sharedCodex, 'auth.json'), '{"token":"shared"}\n', { mode: 0o600 });
    const profile = await addNativeProfile(
      { profileId: 'codex', runner: 'codex', scope: 'work', failoverPriority: 1 },
      home,
      { HOME: home },
    );
    assert.equal(profile.scope, 'work');
    assert.equal(profile.failoverPriority, 1);
    const env = nativeProfileEnvironment(profile, {
      HOME: home,
      OPENAI_API_KEY: 'implicit-override',
      CODEX_API_KEY: 'implicit-override',
      CODEX_LB_API_KEY: 'ambient-lb-key',
      OPENAI_BASE_URL: 'http://127.0.0.1:2455/v1',
    });
    assert.equal(env.CODEX_HOME, profile.directory);
    assert.equal(env.CODEX_SQLITE_HOME, realpathSync(sharedCodex));
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.CODEX_API_KEY, undefined);
    assert.equal(env.CODEX_LB_API_KEY, undefined);
    assert.equal(env.OPENAI_BASE_URL, undefined);
    assert.equal(existsSync(join(profile.directory, 'auth.json')), false);
    assert.equal(
      realpathSync(join(profile.directory, 'sessions')),
      realpathSync(join(sharedCodex, 'sessions')),
    );
    assert.equal(
      realpathSync(join(profile.directory, 'archived_sessions')),
      realpathSync(join(sharedCodex, 'archived_sessions')),
    );
    assert.equal(
      realpathSync(join(profile.directory, 'skills')),
      realpathSync(join(sharedCodex, 'skills')),
    );
    symlinkSync(join(sharedCodex, 'auth.json'), join(profile.directory, 'auth.json'));
    assert.throws(
      () => nativeProfileEnvironment(profile, { HOME: home }),
      /must be a real file, not a symlink/,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('additional runner profiles clear native auth overrides and select their native directories', async () => {
  const home = mkdtempSync(join(tmpdir(), 'native-additional-profiles-'));
  try {
    const cursor = await addNativeProfile({ profileId: 'cursor', runner: 'cursor' }, home);
    const defaultCursor = await addNativeProfile(
      { profileId: 'cursor-default', runner: 'cursor', directory: home },
      home,
    );
    const grok = await addNativeProfile({ profileId: 'grok', runner: 'grok' }, home);
    const base = {
      HOME: home,
      CURSOR_API_KEY: 'api-override',
      CURSOR_AUTH_TOKEN: 'login-override',
      CURSOR_CONFIG_DIR: '/other/config',
      CURSOR_DATA_DIR: '/other/data',
      XDG_CONFIG_HOME: '/other/xdg',
      XAI_API_KEY: 'xai-override',
      GROK_API_KEY: 'grok-override',
      GROK_HOME: '/other/grok',
      SERVICE_PORT: '1234',
    };
    const defaultCursorEnv = nativeProfileEnvironment(defaultCursor, base);
    assert.equal(defaultCursorEnv.HOME, home);
    assert.equal(
      defaultCursorEnv.AGENT_CLI_CREDENTIAL_STORE,
      undefined,
      'The native default backend must remain available',
    );
    assert.equal(defaultCursorEnv.CURSOR_AUTH_TOKEN, undefined);
    const cursorEnv = nativeProfileEnvironment(cursor, base);
    assert.equal(cursorEnv.HOME, cursor.directory);
    assert.equal(cursorEnv.AGENT_CLI_CREDENTIAL_STORE, 'file');
    for (const key of [
      'CURSOR_API_KEY',
      'CURSOR_AUTH_TOKEN',
      'CURSOR_CONFIG_DIR',
      'CURSOR_DATA_DIR',
      'XDG_CONFIG_HOME',
    ])
      assert.equal(
        cursorEnv[key],
        undefined,
        `${key} must not override the selected Cursor profile`,
      );
    const grokEnv = nativeProfileEnvironment(grok, base);
    assert.equal(
      grokEnv.HOME,
      grok.directory,
      'Grok must not discover the ambient home hooks or plugins',
    );
    assert.equal(grokEnv.GROK_HOME, grok.directory);
    assert.equal(grokEnv.XAI_API_KEY, undefined);
    assert.equal(grokEnv.GROK_API_KEY, undefined);
    const defaultGrok = await addNativeProfile(
      { profileId: 'grok-default', runner: 'grok', directory: join(home, '.grok') },
      home,
    );
    assert.equal(nativeProfileEnvironment(defaultGrok, base).HOME, home);
    assert.equal(cursorEnv.SERVICE_PORT, '1234');
    assert.equal(grokEnv.SERVICE_PORT, '1234');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('review preflight uses the configured executable outside PATH', () => {
  const root = mkdtempSync(join(tmpdir(), 'grok-configured-preflight-'));
  try {
    const executable = join(root, 'configured-runner');
    writeFileSync(
      executable,
      `#!${process.execPath}\nconst home=process.argv[process.argv.indexOf('--cwd')+1]===process.env.HOME;process.stdout.write(JSON.stringify({grokVersion:'fixture',hooks:[],mcpServers:[],lspServers:[],permissions:{enforced:[{setting:'nonManagedHooks',enabled:false}]},projectTrusted:home,projectInstructions:[]}));\n`,
      { mode: 0o700 },
    );
    const preflight = nativeRunnerDefinitions.grok.reviewAccountPreflight!;
    execFileSync(process.execPath, ['-e', preflight.script, root, '', executable], {
      env: { ...process.env, PATH: '', GROK_HOME: root },
      timeout: 10_000,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** A promise the test opens by hand. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('active profiles are probed at once: every probe starts before any finishes', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'native-sample-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const profileId of ['a', 'b', 'c'])
    await addNativeProfile({ profileId, runner: 'codex' }, home);
  // A runner's account read is a cold start: each probe waits until the test lets it finish.
  const reads = gate();
  const started: string[] = [];
  const probe = (profile: { id: string }) =>
    inspectNativeProfile(
      profile.id,
      async (current) => {
        started.push(current.id);
        await reads.opened;
        return current.id;
      },
      home,
    );

  const sampling = sampleActiveProfiles(listNativeProfiles(home), probe);
  await settle();
  assert.deepEqual(started, ['a', 'b', 'c']);
  reads.open();
  assert.deepEqual(await sampling, ['a', 'b', 'c']);
});

test('a failed probe is reported once every other probe has settled', async () => {
  const profiles = ['a', 'b'].map((id) => ({
    id,
    runner: 'codex' as const,
    directory: `/profiles/${id}`,
    accountContextId: '00000000-0000-4000-8000-000000000000',
    state: 'active' as const,
  }));
  const slow = gate();
  let finished = 0;
  const probe = async (profile: { id: string }) => {
    if (profile.id === 'a') throw new Error('runner refused');
    await slow.opened;
    finished += 1;
    return profile.id;
  };

  let reported = false;
  const sampling = sampleActiveProfiles(profiles, probe).finally(() => {
    reported = true;
  });
  await settle();
  assert.equal(reported, false);
  slow.open();
  await assert.rejects(sampling, /runner refused/);
  assert.equal(finished, 1);
});
