import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { sessionWorkRoot, workStoreId } from '../observable-work/index.js';

import { nativeSupervisorEnvironment } from './manager/startup-launch.js';
import { setup } from './durability.test-support.js';
import { NativeSessionManager } from './manager.js';
import { recordedSessionFarmHome } from './session-farm-home.js';

test('a launched runner process receives its server-injected session and node identity', async () => {
  const fixture = setup();
  const inherited = process.env.FARMSLOT_NATIVE_SESSION_ID;
  const state = process.env.XDG_STATE_HOME;
  delete process.env.XDG_STATE_HOME;
  // A stale value inherited from the launching process must never reach the child.
  process.env.FARMSLOT_NATIVE_SESSION_ID = '99999999-9999-4999-8999-999999999999';
  const executable = join(fixture.cwd, 'codex');
  const seen = join(fixture.cwd, 'identity.json');
  writeFileSync(
    executable,
    readFileSync(executable, 'utf8').replace(
      "const fs = require('node:fs');",
      `const fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ session: process.env.FARMSLOT_NATIVE_SESSION_ID, node: process.env.FARMSLOT_NATIVE_EXECUTION_NODE_ID, units: process.env.OBSERVABLE_WORK_ROOT, home: process.env.HOME, farm: process.env.FARMSLOT_HOME }));`,
    ),
  );
  const farmHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = join(fixture.cwd, 'farm');
  const manager = new NativeSessionManager(fixture.root);
  try {
    // Some named profiles give their runner another home; the observer stays in this process's.
    for (const env of [undefined, { HOME: join(fixture.cwd, 'profile') }]) {
      const session = await manager.create('owner', { runner: 'codex', cwd: fixture.cwd, env });
      const units = sessionWorkRoot(session.id);
      assert.deepEqual(JSON.parse(readFileSync(seen, 'utf8')), {
        session: session.id,
        node: 'local',
        units,
        home: env?.HOME ?? process.env.HOME,
        farm: join(fixture.cwd, 'farm'),
      });
      // The CLI finds this again when a pane keeps only the session id.
      assert.equal(recordedSessionFarmHome(fixture.root, session.id), join(fixture.cwd, 'farm'));
      assert.equal(session.observableWorkStore, workStoreId({ OBSERVABLE_WORK_ROOT: units }));
    }
  } finally {
    for (const session of manager.list('owner')) await manager.close('owner', session.id);
    if (inherited === undefined) delete process.env.FARMSLOT_NATIVE_SESSION_ID;
    else process.env.FARMSLOT_NATIVE_SESSION_ID = inherited;
    if (farmHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = farmHome;
    if (state !== undefined) process.env.XDG_STATE_HOME = state;
    fixture.restore();
  }
});

test('the supervisor carries its node id and never an inherited session id', () => {
  const environment = nativeSupervisorEnvironment(
    {
      PATH: '/bin',
      FARMSLOT_NATIVE_SESSION_ID: '99999999-9999-4999-8999-999999999999',
      FARMSLOT_NATIVE_EXECUTION_NODE_ID: 'stale',
      OBSERVABLE_WORK_ROOT: '/that/session',
    },
    'mini',
  );
  assert.deepEqual(environment, { PATH: '/bin', FARMSLOT_NATIVE_EXECUTION_NODE_ID: 'mini' });
});

test('a root the operator gave the host itself still reaches its workers', () => {
  const environment = nativeSupervisorEnvironment({ OBSERVABLE_WORK_ROOT: '/units' }, 'mini');
  assert.equal(environment.OBSERVABLE_WORK_ROOT, '/units');
});
