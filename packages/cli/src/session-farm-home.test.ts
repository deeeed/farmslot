import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test, { type TestContext } from 'node:test';

import { recordSessionFarmHome } from '@farmslot/agent-runtime/native/session-farm-home';

import { resolveLoginProfileName } from './commands/auth.js';
import { bootstrapFarmslotHome } from './onboarding/workspace.js';
import { loadProfiles, resolveGatewayTarget } from './gateway-profiles.js';
import { assertSessionFarmHome, sessionFarmHome } from './session-farm-home.js';

const SESSION = '43e1c599-82cc-4a10-bd77-9b5f731d8819';
const IN_SESSION = { FARMSLOT_NATIVE_SESSION_ID: SESSION };

function userHome(t: TestContext, files: string[] = []): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fs-session-home-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), file.endsWith('instance.json') ? '{"layout":2}' : '');
  }
  return root;
}

/** Runs `check` with HOME at `home` and no farm home, as a tmux pane has it. */
function withUserHome(home: string, check: () => void): void {
  const saved = { HOME: process.env.HOME, FARMSLOT_HOME: process.env.FARMSLOT_HOME };
  process.env.HOME = home;
  delete process.env.FARMSLOT_HOME;
  try {
    check();
  } finally {
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
}

const journal = (home: string, host = '') =>
  join(home, 'native-sessions', host, 'sessions', `${SESSION}.journal`);

/** The home found from `root`, relative to it. */
function foundIn(root: string, env: NodeJS.ProcessEnv = IN_SESSION): string | undefined {
  let found: string | undefined;
  withUserHome(root, () => {
    found = sessionFarmHome(env);
  });
  return found && relative(root, found);
}

for (const [where, record] of [
  ['a local chat', journal('.farmslot-dev')],
  ['a node chat', journal('.farmslot-dev', 'nodes/macwork')],
  ['an archived chat', `.farmslot-dev/native-sessions/nodes/macwork/archive/${SESSION}.journal`],
] as const)
  test(`without a recorded home, ${where} uses the home that keeps its journal`, (t) => {
    const root = userHome(t, ['.farmslot/gateways.json', '.farmslot-dev/gateways.json', record]);
    assert.equal(foundIn(root), '.farmslot-dev');
  });

test('a layout 2 home keeps its session records under state', (t) => {
  const root = userHome(t, [
    '.farmslot-lab/config/instance.json',
    `.farmslot-lab/state/native-sessions/sessions/${SESSION}.journal`,
  ]);
  assert.equal(foundIn(root), '.farmslot-lab');
});

test('the home the host recorded wins over the home that keeps the journal', (t) => {
  const root = userHome(t, [
    journal('.farmslot'),
    `.farmslot/native-sessions/workers/owner/${SESSION}/host.json`,
  ]);
  const sessions = join(root, '.farmslot/native-sessions/sessions');
  chmodSync(sessions, 0o700);
  // The pool gives this worker a service home; its node keeps the journal in the default one.
  recordSessionFarmHome(sessions, SESSION, { FARMSLOT_HOME: join(root, 'service-home') }, root);
  assert.equal(foundIn(root), 'service-home');
  withUserHome(root, () =>
    assert.throws(() => assertSessionFarmHome(IN_SESSION), /FARMSLOT_HOME is missing/),
  );
});

test('a worker of a host that recorded no home is refused, never guessed', (t) => {
  const root = userHome(t, [
    journal('.farmslot'),
    `.farmslot/native-sessions/workers/owner/${SESSION}/host.json`,
  ]);
  assert.equal(foundIn(root), undefined);
  withUserHome(root, () =>
    assert.throws(() => assertSessionFarmHome(IN_SESSION), /FARMSLOT_HOME is missing/),
  );
});

test('no home is chosen without a session, for an unsafe id, or between two copies', (t) => {
  const root = userHome(t, [journal('.farmslot-dev')]);
  assert.equal(foundIn(root, {}), undefined);
  assert.equal(foundIn(root, { FARMSLOT_NATIVE_SESSION_ID: `../sessions/${SESSION}` }), undefined);
  symlinkSync(join(root, '.farmslot-dev'), join(root, '.farmslot-link'));
  assert.ok(foundIn(root), 'a link to the same home is not a second copy');
  mkdirSync(dirname(join(root, journal('.farmslot-backup'))), { recursive: true });
  writeFileSync(join(root, journal('.farmslot-backup')), '');
  assert.equal(foundIn(root), undefined);
});

test('the home an installation saved is searched, and never stands in for a lost one', (t) => {
  const root = userHome(t, [join('workspace', 'state.json')]);
  const custom = join(root, 'custom-home');
  writeFileSync(
    join(root, 'workspace/state.json'),
    JSON.stringify({ schema_version: 1, home_dir: custom }),
  );
  const bootstrapped = (session: NodeJS.ProcessEnv) => {
    const env: NodeJS.ProcessEnv = { ...session, FARMSLOT_WORKSPACE: join(root, 'workspace') };
    withUserHome(root, () => bootstrapFarmslotHome(env));
    return env.FARMSLOT_HOME;
  };
  assert.equal(bootstrapped({}), custom);
  assert.equal(bootstrapped(IN_SESSION), undefined);
  mkdirSync(dirname(join(root, journal('custom-home'))), { recursive: true });
  writeFileSync(join(root, journal('custom-home')), '');
  assert.equal(bootstrapped(IN_SESSION), custom);
  // A stale copy in the default home makes the answer ambiguous, for startup and the guard alike.
  mkdirSync(dirname(join(root, journal('.farmslot'))), { recursive: true });
  writeFileSync(join(root, journal('.farmslot')), '');
  assert.equal(bootstrapped(IN_SESSION), undefined);
  withUserHome(root, () =>
    assert.throws(
      () => assertSessionFarmHome({ ...IN_SESSION, FARMSLOT_WORKSPACE: join(root, 'workspace') }),
      /FARMSLOT_HOME is missing/,
    ),
  );
});

test('startup recovers the home of a session and leaves a human shell and an explicit home alone', (t) => {
  const root = userHome(t, [journal('.farmslot-dev')]);
  withUserHome(root, () => {
    const session: NodeJS.ProcessEnv = { ...IN_SESSION };
    bootstrapFarmslotHome(session);
    assert.equal(session.FARMSLOT_HOME, join(root, '.farmslot-dev'));
    const human: NodeJS.ProcessEnv = {};
    bootstrapFarmslotHome(human);
    assert.equal(human.FARMSLOT_HOME, undefined);
    const explicit: NodeJS.ProcessEnv = { ...IN_SESSION, FARMSLOT_HOME: '/elsewhere' };
    bootstrapFarmslotHome(explicit);
    assert.equal(explicit.FARMSLOT_HOME, '/elsewhere');
  });
});

test('a stored sign-in is refused when the session has no known home', (t) => {
  const root = userHome(t);
  const url = 'ws://127.0.0.1:7801';
  mkdirSync(join(root, '.farmslot'));
  writeFileSync(
    join(root, '.farmslot/gateways.json'),
    JSON.stringify({ active: 'me', gateways: { me: { url, authMode: 'token', secret: 's' } } }),
  );
  withUserHome(root, () => {
    const refusal = /FARMSLOT_HOME is missing in native session/;
    assert.throws(() => resolveGatewayTarget({}, IN_SESSION), refusal);
    assert.throws(() => resolveGatewayTarget({ url }, IN_SESSION), refusal);
    assert.throws(() => resolveGatewayTarget({}, { ...IN_SESSION, GW_URL: url }), refusal);
    const profiles = loadProfiles();
    assert.throws(
      () => resolveLoginProfileName(undefined, {}, profiles, { ...IN_SESSION, GW_URL: url }),
      refusal,
    );
    // Naming the profile is a choice, and an address without a stored profile sends no credential.
    assert.equal(resolveGatewayTarget({ gateway: 'me' }, IN_SESSION).profileName, 'me');
    assert.equal(
      resolveGatewayTarget({ url: 'ws://127.0.0.1:9' }, IN_SESSION).credential,
      undefined,
    );
    assert.equal(resolveGatewayTarget({}, {}).profileName, 'me');
  });
});

test('a session of the default home keeps using it', (t) => {
  const root = userHome(t, [journal('.farmslot')]);
  withUserHome(root, () => assert.doesNotThrow(() => assertSessionFarmHome(IN_SESSION)));
});
