import assert from 'node:assert/strict';
import test from 'node:test';

import {
  computerUseCallRefusal,
  parseComputerUseDriverPin,
  parseComputerUsePolicy,
  parseProjectComputerUse,
} from '../../src/index.js';

const profile = {
  allowed_apps: [{ bundle_id: 'com.example.app' }],
  allowed_tools: ['launch_app', 'click'],
  expires_after: '15m',
  idle_timeout: '90s',
};
const parse = (change: object) => parseProjectComputerUse({ app: { ...profile, ...change } }, 'p');

test('a profile is normalized, with nothing required of the microphone by default', () => {
  assert.deepEqual(parse({}), {
    app: {
      allowedApps: [{ bundleId: 'com.example.app' }],
      allowedTools: ['launch_app', 'click'],
      expiresAfterMs: 900_000,
      idleTimeoutMs: 90_000,
      preconditions: { audioInput: false, microphone: false },
    },
  });
  assert.equal(parseProjectComputerUse(undefined, 'p'), undefined);
});

test('a profile may only name bundle ids or apps built in the slot checkout', () => {
  const executable = '{{repo}}/build/App.app/Contents/MacOS/App';
  assert.deepEqual(parse({ allowed_apps: [{ executable }] })?.app?.allowedApps, [{ executable }]);
  for (const app of [
    { bundle_id: 'com.example.app', executable },
    {},
    { executable: '/Applications/App.app/Contents/MacOS/App' },
    { executable: '{{repo}}/../App.app/Contents/MacOS/App' },
    { executable: '{{repo}}/bin/tool' },
  ])
    assert.throws(() => parse({ allowed_apps: [app] }), JSON.stringify(app));
});

test('a profile cannot widen what the driver may do', () => {
  for (const change of [
    { allowed_tools: ['run_shell'] },
    { allowed_tools: [] },
    { desktop: { display: true } },
    { expires_after: '1h' },
    { locked_input: true },
    { preconditions: { camera: true } },
  ])
    assert.throws(() => parse(change), JSON.stringify(change));
});

test('a machine is off until its pool says otherwise', () => {
  assert.equal(parseComputerUsePolicy(undefined, 'pool'), 'off');
  assert.equal(parseComputerUsePolicy({ policy: 'attended' }, 'pool'), 'attended');
  assert.throws(() => parseComputerUsePolicy({ policy: 'on' }, 'pool'));
  assert.throws(() => parseComputerUsePolicy({}, 'pool'));
});

test('a driver pin needs full hashes and an https source', () => {
  const pin = {
    version: '1.2.3',
    url: 'https://example.com/driver.tar.gz',
    archiveSha256: 'a'.repeat(64),
    executableSha256: 'b'.repeat(64),
    teamId: 'ABCDE12345',
  };
  assert.deepEqual(parseComputerUseDriverPin({ ...pin, note: 'ignored' }), pin);
  for (const change of [
    { url: 'http://example.com/driver.tar.gz' },
    { executableSha256: 'b' },
    { version: 'latest' },
  ])
    assert.throws(() => parseComputerUseDriverPin({ ...pin, ...change }));
});

test('input is refused unless it goes to one window, unlocked and in the background', () => {
  const target = { kind: 'window', pid: 10, window_id: 20 };
  const refusal = (tool: string, args: Record<string, unknown>) =>
    computerUseCallRefusal(tool, args)?.code;
  assert.equal(refusal('click', { element_token: 't', target }), undefined);
  assert.equal(
    refusal('press_key', { key: 'a', target, locked_input: true }),
    'LOCKED_INPUT_FORBIDDEN',
  );
  // Even `false` is refused: nothing here has a reason to name the option.
  assert.equal(
    refusal('press_key', { key: 'a', target, locked_input: false }),
    'LOCKED_INPUT_FORBIDDEN',
  );
  assert.equal(refusal('click', { target, delivery_mode: 'foreground' }), 'FOREGROUND_FORBIDDEN');
  assert.equal(refusal('click', { element_token: 't' }), 'WINDOW_TARGET_REQUIRED');
  assert.equal(refusal('click', { target: { kind: 'display' } }), 'WINDOW_TARGET_REQUIRED');
  assert.equal(refusal('launch_app', { bundle_id: 'a', args: ['--x'] }), 'ARGUMENT_NOT_ALLOWED');
  assert.equal(refusal('run_shell', {}), 'TOOL_NOT_ALLOWED');
  assert.equal(
    computerUseCallRefusal('click', { target }, ['launch_app'])?.code,
    'TOOL_NOT_ALLOWED',
  );
});
