const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { delimiter, join } = require('node:path');

const script = join(__dirname, '..', 'sign-macos-binary.sh');

/** The arguments of the signing call, recorded by a stand-in codesign. */
function signingArgs(t, env) {
  const dir = mkdtempSync(join(tmpdir(), 'capture-helper-sign-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'capture-helper');
  const log = join(dir, 'calls');
  writeFileSync(bin, '');
  writeFileSync(
    join(dir, 'codesign'),
    '#!/bin/bash\n{ printf "%s\\n" "$@"; echo ---; } >> "$CODESIGN_LOG"\n',
    { mode: 0o755 },
  );
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('CAPTURE_HELPER_CODESIGN_')),
  );
  const result = spawnSync('bash', [script, bin], {
    encoding: 'utf8',
    env: {
      ...inherited,
      ...env,
      CODESIGN_LOG: log,
      PATH: `${dir}${delimiter}${process.env.PATH}`,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const args = readFileSync(log, 'utf8').split('---\n')[0].trim().split('\n');
  assert.equal(args.pop(), bin);
  return args;
}

test('ad-hoc signing asks for no timestamp and sets no identifier', (t) => {
  assert.deepEqual(signingArgs(t, {}), [
    '--force',
    '--options',
    'runtime',
    '--timestamp=none',
    '-s',
    '-',
  ]);
});

test('a real identity gets a secure timestamp and the fixed identifier', (t) => {
  const identity = 'Developer ID Application: Example (TEAM123456)';
  assert.deepEqual(signingArgs(t, { CAPTURE_HELPER_CODESIGN_IDENTITY: identity }), [
    '--force',
    '--options',
    'runtime',
    '--timestamp',
    '--identifier',
    'io.farmslot.capture-helper',
    '-s',
    identity,
  ]);
});

test('the identifier and keychain can be overridden', (t) => {
  const args = signingArgs(t, {
    CAPTURE_HELPER_CODESIGN_IDENTITY: 'Developer ID',
    CAPTURE_HELPER_CODESIGN_IDENTIFIER: 'com.example.helper',
    CAPTURE_HELPER_CODESIGN_KEYCHAIN: '/tmp/build.keychain',
  });
  assert.equal(args[args.indexOf('--identifier') + 1], 'com.example.helper');
  assert.equal(args[args.indexOf('--keychain') + 1], '/tmp/build.keychain');
});
