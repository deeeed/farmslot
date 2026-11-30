import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { assertTabGatewayUrlMatches, parseLoginArgs, resolveLoginCredential } from './cdp.mjs';

test('cdp login verifies the pinned tab gateway URL before entering any credential', () => {
  assert.doesNotThrow(() =>
    assertTabGatewayUrlMatches('ws://127.0.0.1:7777/ws', 'ws://127.0.0.1:7777'),
  );
  assert.doesNotThrow(() =>
    assertTabGatewayUrlMatches('wss://gw.example/ws/', 'wss://gw.example/ws'),
  );
  assert.throws(
    () => assertTabGatewayUrlMatches('ws://127.0.0.1:8888/ws', 'ws://127.0.0.1:7777/ws'),
    /pinned tab gateway URL .* does not match/,
  );
  assert.throws(
    () => assertTabGatewayUrlMatches('ws://192.168.1.50:7777/ws', 'wss://gw.example/ws'),
    /pinned tab gateway URL .* does not match/,
  );
  assert.throws(
    () => assertTabGatewayUrlMatches('', 'ws://127.0.0.1:7777/ws'),
    /pinned tab gateway URL \(unset\) does not match/,
  );
  assert.throws(
    () => assertTabGatewayUrlMatches('not-a-url', 'ws://127.0.0.1:7777/ws'),
    /pinned tab gateway URL \(not-a-url\) does not match/,
  );
});

test('cdp login parses --username with --password-stdin and --password-file while refusing raw argv passwords', () => {
  assert.deepEqual(parseLoginArgs(['doctor']), {
    hash: 'doctor',
    username: undefined,
    passwordStdin: false,
    passwordFile: undefined,
  });

  assert.deepEqual(parseLoginArgs(['doctor', '--username', 'alice', '--password-stdin']), {
    hash: 'doctor',
    username: 'alice',
    passwordStdin: true,
    passwordFile: undefined,
  });

  assert.deepEqual(parseLoginArgs(['doctor', '--password-file', '/tmp/pw', '--username', 'bob']), {
    hash: 'doctor',
    username: 'bob',
    passwordStdin: false,
    passwordFile: '/tmp/pw',
  });

  // Never accept raw passwords in argv or conflicting sources.
  assert.throws(() => parseLoginArgs(['doctor', '--password', 'secret']), /usage: cdp\.mjs login/);
  assert.throws(
    () => parseLoginArgs(['doctor', '--password-stdin', '--password-file', '/tmp/pw']),
    /either --password-stdin or --password-file/,
  );
  assert.throws(() => parseLoginArgs([]), /usage: cdp\.mjs login/);
});

test('cdp login resolves password from stdin or fixture file without requiring a token profile', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cdp-login-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Stdin password preserves internal and trailing spaces, stripping only the final line ending.
  const fromStdin = resolveLoginCredential(parseLoginArgs(['doctor', '--password-stdin']), null, {
    readStdin: () => '  my passphrase  \n',
  });
  assert.deepEqual(fromStdin, { secret: '  my passphrase  ', mode: 'password' });

  // Fixture file password works with no FARMSLOT_GATEWAY_PROFILE token.
  const filePath = join(dir, 'password.txt');
  writeFileSync(filePath, 'fixture password\r\n', 'utf8');
  const fromFile = resolveLoginCredential(
    parseLoginArgs(['doctor', '--password-file', filePath, '--username', 'owner']),
    null,
  );
  assert.deepEqual(fromFile, { secret: 'fixture password', mode: 'password' });

  // Empty password input is refused.
  assert.throws(
    () =>
      resolveLoginCredential(parseLoginArgs(['doctor', '--password-stdin']), null, {
        readStdin: () => '\n',
      }),
    /Password input cannot be empty/,
  );

  // Token profile remains the default when no password flag is provided.
  assert.deepEqual(resolveLoginCredential(parseLoginArgs(['doctor']), { token: 'fs_tok_123' }), {
    secret: 'fs_tok_123',
    mode: 'token',
  });

  // Missing both token profile and password input fails clearly.
  assert.throws(
    () => resolveLoginCredential(parseLoginArgs(['doctor']), null),
    /--password-stdin, or --password-file/,
  );
});
