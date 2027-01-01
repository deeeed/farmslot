import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { recordedSessionFarmHome, recordSessionFarmHome } from './session-farm-home.js';

test("a session's farm home is the one its own runner resolves", (t) => {
  const sessions = mkdtempSync(join(tmpdir(), 'farm-homes-'));
  t.after(() => rmSync(sessions, { recursive: true, force: true }));
  const recorded = (environment: NodeJS.ProcessEnv) => {
    recordSessionFarmHome(sessions, 'session', environment, '/checkout');
    return recordedSessionFarmHome(sessions, 'session');
  };
  assert.equal(recordedSessionFarmHome(sessions, 'session'), undefined);
  assert.equal(recorded({ HOME: '/profile', FARMSLOT_HOME: '/farm' }), '/farm');
  assert.equal(recorded({ HOME: '/profile' }), '/profile/.farmslot');
  assert.equal(
    recorded({ HOME: '/profile', FARMSLOT_HOME: '~/.farmslot-dev' }),
    '/profile/.farmslot-dev',
  );
  assert.equal(recorded({ HOME: '/profile', FARMSLOT_HOME: './.farmslot' }), '/checkout/.farmslot');
  assert.equal(recorded({}), join(homedir(), '.farmslot'));
});
