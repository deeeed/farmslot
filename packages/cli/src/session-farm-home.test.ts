import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { bootstrapFarmslotHome } from './onboarding/workspace.js';
import { resolveGatewayTarget } from './gateway-profiles.js';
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

for (const [where, home, record] of [
  ['a local chat', '.farmslot-dev', 'native-sessions/sessions/ID.journal'],
  ['a node chat', '.farmslot-dev', 'native-sessions/nodes/macwork/sessions/ID.journal'],
  ['an archived chat', '.farmslot-dev', 'native-sessions/nodes/macwork/archive/ID.journal'],
  ['a managed worker', '.farmslot', 'native-sessions/workers/owner/ID/session.json'],
] as const)
  test(`the session's home is the one that records ${where}`, (t) => {
    const root = userHome(t, [
      '.farmslot/gateways.json',
      '.farmslot-dev/gateways.json',
      join(home, record.replace('ID', SESSION)),
    ]);
    assert.equal(sessionFarmHome(IN_SESSION, root), join(root, home));
  });

test('a layout 2 home keeps its session records under state', (t) => {
  const root = userHome(t, [
    '.farmslot-lab/config/instance.json',
    `.farmslot-lab/state/native-sessions/sessions/${SESSION}.journal`,
  ]);
  assert.equal(sessionFarmHome(IN_SESSION, root), join(root, '.farmslot-lab'));
});

test('no home is chosen without a session, for an unsafe id, or between two copies', (t) => {
  const record = `native-sessions/sessions/${SESSION}.journal`;
  const root = userHome(t, [join('.farmslot-dev', record)]);
  assert.equal(sessionFarmHome({}, root), undefined);
  assert.equal(
    sessionFarmHome({ FARMSLOT_NATIVE_SESSION_ID: `../sessions/${SESSION}` }, root),
    undefined,
  );
  symlinkSync(join(root, '.farmslot-dev'), join(root, '.farmslot-link'));
  assert.ok(sessionFarmHome(IN_SESSION, root), 'a link to the same home is not a second copy');
  mkdirSync(join(root, '.farmslot-backup/native-sessions/sessions'), { recursive: true });
  writeFileSync(join(root, '.farmslot-backup', record), '');
  assert.equal(sessionFarmHome(IN_SESSION, root), undefined);
});

test('startup recovers the home of a session and leaves a human shell and an explicit home alone', (t) => {
  const root = userHome(t, [`.farmslot-dev/native-sessions/sessions/${SESSION}.journal`]);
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
  const root = userHome(t, [`.farmslot/native-sessions/sessions/${SESSION}.journal`]);
  withUserHome(root, () => assert.doesNotThrow(() => assertSessionFarmHome(IN_SESSION)));
});
