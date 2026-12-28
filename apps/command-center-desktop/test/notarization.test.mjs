import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  requireHelperSignature,
  requireNotarizationCredentials,
  verifyDistribution,
} from '../scripts/notarization.mjs';

test('distribution rejects missing or incomplete notarization credentials before build', () => {
  assert.throws(() => requireNotarizationCredentials({}), /credentials are required/);
  assert.throws(
    () => requireNotarizationCredentials({ APPLE_ID: 'user', APPLE_KEYCHAIN_PROFILE: 'valid' }),
    /Missing.*PASSWORD/,
  );
  assert.throws(() => requireNotarizationCredentials({ APPLE_API_KEY: 'file' }), /Missing.*KEY_ID/);
  assert.throws(() => requireNotarizationCredentials({ APPLE_KEYCHAIN_PROFILE: ' ' }), /Missing/);
  assert.doesNotThrow(() =>
    requireNotarizationCredentials({
      APPLE_ID: 'user',
      APPLE_APP_SPECIFIC_PASSWORD: 'secret',
      APPLE_TEAM_ID: 'team',
    }),
  );
  assert.doesNotThrow(() =>
    requireNotarizationCredentials({
      APPLE_API_KEY: 'file',
      APPLE_API_KEY_ID: 'id',
      APPLE_API_ISSUER: 'issuer',
    }),
  );
  assert.doesNotThrow(() => requireNotarizationCredentials({ APPLE_KEYCHAIN_PROFILE: 'profile' }));
});

const appSignature = 'Identifier=io.farmslot.command-center\nTeamIdentifier=TEAM123456\n';
const helperSignature = [
  'Identifier=io.farmslot.capture-helper',
  'CodeDirectory v=20500 size=3131 flags=0x10000(runtime) hashes=87+7 location=embedded',
  'Timestamp=28 Dec 2026 at 10:00:00',
  'TeamIdentifier=TEAM123456',
].join('\n');

test('the bundled helper needs the team of the app, its identifier, runtime and timestamp', () => {
  assert.doesNotThrow(() => requireHelperSignature(helperSignature, appSignature));
  const cases = [
    ['Identifier=io.farmslot.capture-helper', 'Identifier=capture-helper', /signed as/],
    ['TeamIdentifier=TEAM123456', 'TeamIdentifier=OTHER', /by team OTHER/],
    ['TeamIdentifier=TEAM123456', 'TeamIdentifier=not set', /by team not set/],
    ['0x10000(runtime)', '0x0(none)', /hardened runtime/],
    ['Timestamp=', 'Signed Time=', /secure timestamp/],
  ];
  for (const [from, to, message] of cases) {
    assert.throws(
      () => requireHelperSignature(helperSignature.replace(from, to), appSignature),
      message,
    );
  }
});

test('distribution checks the signature, the helper, the stapled ticket and Gatekeeper', () => {
  const calls = [];
  const run = (command, args) => calls.push([command, ...args.slice(0, -1)].join(' '));
  const describe = (file) => (file.endsWith('.app') ? appSignature : helperSignature);
  verifyDistribution('/x/Farmslot.app', run, describe);
  assert.deepEqual(calls, [
    'codesign --verify --deep --strict',
    'xcrun stapler validate',
    'spctl --assess --type execute --verbose',
  ]);
  assert.throws(() => verifyDistribution('/x/Farmslot.app', run, () => appSignature), /signed as/);
});
