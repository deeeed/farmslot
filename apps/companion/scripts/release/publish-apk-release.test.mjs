import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const scripts = path.dirname(fileURLToPath(import.meta.url));
const COMMIT = 'a'.repeat(40);

// The real script runs; only eas (read-only build:view) and keys-run (the publisher) are stubbed.
function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'companion-apk-release-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, 'apps/companion');
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  cpSync(scripts, path.join(app, 'scripts/release'), { recursive: true });
  const log = path.join(root, 'calls.jsonl');
  const artifact = path.join(root, 'eas-artifact.apk');
  writeFileSync(artifact, 'eas-apk-bytes');
  const stub = `#!/usr/bin/env node
const fs=require('node:fs');const path=require('node:path');
const name=path.basename(process.argv[1]);const args=process.argv.slice(2);
const entry={bin:name,args};
const asset=args.find((arg)=>arg.endsWith('.apk'));
if(name==='keys-run'&&asset){entry.assetName=path.basename(asset);entry.assetBytes=fs.readFileSync(asset,'utf8');}
fs.appendFileSync(process.env.APK_TEST_LOG,JSON.stringify(entry)+'\\n');
if(name==='eas')console.log(process.env.APK_TEST_BUILD);
`;
  for (const name of ['eas', 'keys-run']) {
    writeFileSync(path.join(bin, name), stub, { mode: 0o755 });
  }
  const build = (overrides = {}) =>
    JSON.stringify({
      id: 'build-1',
      status: 'FINISHED',
      platform: 'ANDROID',
      buildProfile: 'production_apk',
      appVersion: '0.42.1',
      gitCommitHash: COMMIT,
      artifacts: { buildUrl: `file://${artifact}` },
      ...overrides,
    });
  const run = (args = [], buildOverrides = {}) => {
    const env = {
      ...process.env,
      EAS_CLI_BIN: path.join(bin, 'eas'),
      KEYS_RUN_BIN: path.join(bin, 'keys-run'),
      APK_TEST_LOG: log,
      APK_TEST_BUILD: build(buildOverrides),
    };
    delete env.NODE_TEST_CONTEXT;
    delete env.COMPANION_GITHUB_REPO;
    return spawnSync(
      '/bin/bash',
      [path.join(app, 'scripts/release/publish-apk-release.sh'), ...args],
      { env, encoding: 'utf8', timeout: 15000 },
    );
  };
  const calls = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : [];
  return { root, run, calls };
}

test('dry run takes the tag and target from the EAS build and only reads EAS', (t) => {
  const f = fixture(t);
  const result = f.run(['--build-id', 'build-1']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /DRY RUN/);
  assert.match(result.stdout, /Tag: companion-v0\.42\.1\n/);
  assert.match(result.stdout, new RegExp(`Target: ${COMMIT}\\n`));
  assert.match(
    result.stdout,
    new RegExp(
      `keys-run GH_TOKEN=GITHUB_TOKEN_DEEEED -- gh release create companion-v0\\.42\\.1 .*farmslot-companion\\.apk --repo deeeed/farmslot --target ${COMMIT}`,
    ),
  );
  assert.doesNotMatch(result.stdout, /--prerelease/);
  assert.deepEqual(
    f.calls().map((call) => [call.bin, ...call.args]),
    [['eas', 'build:view', 'build-1', '--json']],
  );
});

test('flags override tag, title, and notes; preview publishes a prerelease', (t) => {
  const f = fixture(t);
  const preview = { buildProfile: 'preview_apk' };
  const custom = f.run(
    ['--build-id', 'b', '--variant', 'preview', '--tag=rc', '--title', 'RC', '--notes', 'N'],
    preview,
  );
  assert.equal(custom.status, 0, custom.stderr);
  assert.match(
    custom.stdout,
    /gh release create rc .*farmslot-companion-preview\.apk .*--title RC --notes N --prerelease/,
  );
  const defaults = f.run(['--build-id', 'b', '--variant', 'preview'], preview);
  assert.match(defaults.stdout, /Tag: companion-v0\.42\.1-preview\n/);
});

test('rejects bad sources and flags before calling any tool', (t) => {
  const f = fixture(t);
  const apk = path.join(f.root, 'local.apk');
  const aab = path.join(f.root, 'build.aab');
  writeFileSync(apk, 'apk');
  writeFileSync(aab, 'bundle');
  const cases = [
    [[], /exactly one of --build-id/],
    [['--build-id', 'b', '--apk', apk], /exactly one of --build-id/],
    [['--apk', path.join(f.root, 'nope.apk'), '--tag', 'x', '--target', COMMIT], /APK not found/],
    [['--apk', aab, '--tag', 'x', '--target', COMMIT, '--execute'], /must point to a \.apk file/],
    [['--apk', apk, '--execute'], /--apk needs --tag and --target/],
    [['--build-id', 'b', '--target', 'abc123'], /full 40-character commit SHA/],
    [['--build-id', 'b', '--variant', 'development'], /unsupported variant 'development'/],
    [['--bogus'], /unknown option '--bogus'/],
  ];
  for (const [args, message] of cases) {
    const result = f.run(args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, message, args.join(' '));
  }
  assert.deepEqual(f.calls(), []);
});

test('refuses an EAS build that does not match the release', (t) => {
  const f = fixture(t);
  const cases = [
    [{ buildProfile: 'production' }, /profile production is not production_apk/],
    [{ status: 'IN_PROGRESS' }, /status IN_PROGRESS is not FINISHED/],
    [{ artifacts: { buildUrl: 'https://expo.dev/a.aab' } }, /artifact is not an \.apk/],
    [{ gitCommitHash: null }, /gitCommitHash is missing/],
  ];
  for (const [build, message] of cases) {
    const result = f.run(['--build-id', 'b', '--execute'], build);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  }
  const other = 'b'.repeat(40);
  const mismatch = f.run(['--build-id', 'b', '--target', other]);
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /differs from the build commit/);
  assert.ok(f.calls().every((call) => call.bin === 'eas'));
});

test('execute with --build-id downloads that build and tags its commit', (t) => {
  const f = fixture(t);
  const result = f.run(['--build-id', 'build-1', '--execute']);
  assert.equal(result.status, 0, result.stderr);
  const release = f.calls().find((call) => call.bin === 'keys-run');
  assert.equal(release.assetName, 'farmslot-companion.apk');
  assert.equal(release.assetBytes, 'eas-apk-bytes');
  assert.deepEqual(release.args.slice(0, 6), [
    'GH_TOKEN=GITHUB_TOKEN_DEEEED',
    '--',
    'gh',
    'release',
    'create',
    'companion-v0.42.1',
  ]);
  assert.equal(release.args[release.args.indexOf('--target') + 1], COMMIT);
});

test('execute with --apk uploads the local file under the given tag and target', (t) => {
  const f = fixture(t);
  const local = path.join(f.root, 'app-release.apk');
  writeFileSync(local, 'local-apk-bytes');
  const result = f.run([
    '--apk',
    local,
    '--tag',
    'companion-v1.2.3',
    '--target',
    COMMIT,
    '--execute',
  ]);
  assert.equal(result.status, 0, result.stderr);
  const calls = f.calls();
  assert.deepEqual(
    calls.map((call) => call.bin),
    ['keys-run'],
  );
  assert.equal(calls[0].assetName, 'farmslot-companion.apk');
  assert.equal(calls[0].assetBytes, 'local-apk-bytes');
  assert.equal(calls[0].args[5], 'companion-v1.2.3');
  assert.equal(calls[0].args[calls[0].args.indexOf('--target') + 1], COMMIT);
});
