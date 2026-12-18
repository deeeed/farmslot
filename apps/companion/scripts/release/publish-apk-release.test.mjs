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

function fixture(t, { version = '3.4.5' } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'companion-apk-release-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, 'apps/companion');
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  cpSync(scripts, path.join(app, 'scripts/release'), { recursive: true });
  writeFileSync(path.join(app, 'package.json'), JSON.stringify({ version }));
  const log = path.join(root, 'calls.jsonl');
  const builtApk = path.join(root, 'eas-artifact.apk');
  writeFileSync(builtApk, 'eas-apk-bytes');
  // Stubs record their argv and, for gh, which asset file name and bytes were uploaded.
  const stub = `#!/usr/bin/env node
const fs=require('node:fs');const path=require('node:path');
const name=path.basename(process.argv[1]);const args=process.argv.slice(2);
const entry={bin:name,args};
const asset=args.find((arg)=>arg.endsWith('.apk'));
if(name==='keys-run'&&asset){entry.assetName=path.basename(asset);entry.assetBytes=fs.readFileSync(asset,'utf8');}
fs.appendFileSync(process.env.APK_TEST_LOG,JSON.stringify(entry)+'\\n');
if(name==='eas'&&args.includes('build:list')){
  const builds=process.env.APK_TEST_NO_BUILD?[]:[{id:'b1',status:'FINISHED',artifacts:{buildUrl:'file://'+process.env.APK_TEST_ARTIFACT}}];
  console.log(JSON.stringify(builds));
}
`;
  for (const name of ['eas', 'keys-run']) {
    writeFileSync(path.join(bin, name), stub, { mode: 0o755 });
  }
  const run = (args = [], extra = {}) => {
    const env = {
      ...process.env,
      EAS_CLI_BIN: path.join(bin, 'eas'),
      KEYS_RUN_BIN: path.join(bin, 'keys-run'),
      APK_TEST_LOG: log,
      APK_TEST_ARTIFACT: builtApk,
      ...extra,
    };
    delete env.NODE_TEST_CONTEXT;
    delete env.COMPANION_GITHUB_REPO;
    return spawnSync(
      '/bin/bash',
      [path.join(app, 'scripts/release/publish-apk-release.sh'), ...args],
      {
        env,
        encoding: 'utf8',
        timeout: 15000,
      },
    );
  };
  return {
    root,
    run,
    calls: () =>
      existsSync(log)
        ? readFileSync(log, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line))
        : [],
  };
}

test('dry run derives the tag from package.json and calls no tools', (t) => {
  const f = fixture(t, { version: '0.42.1' });
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /DRY RUN/);
  assert.match(result.stdout, /Tag: companion-v0\.42\.1\n/);
  assert.match(result.stdout, /Asset: farmslot-companion\.apk/);
  assert.match(
    result.stdout,
    /build:list --platform android --build-profile production_apk --status finished --limit 1 --json/,
  );
  assert.match(
    result.stdout,
    /keys-run GH_TOKEN=GITHUB_TOKEN_DEEEED -- gh release create companion-v0\.42\.1 .*farmslot-companion\.apk --repo deeeed\/farmslot/,
  );
  assert.doesNotMatch(result.stdout, /--prerelease/);
  assert.deepEqual(f.calls(), []);
});

test('flags override variant, tag, title, and notes', (t) => {
  const f = fixture(t);
  const result = f.run([
    '--variant',
    'preview',
    '--tag=companion-v9-rc',
    '--title',
    'RC build',
    '--notes',
    'Fixture notes',
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Tag: companion-v9-rc\n/);
  assert.match(result.stdout, /--build-profile preview_apk/);
  assert.match(
    result.stdout,
    /gh release create companion-v9-rc .*farmslot-companion-preview\.apk .*--title RC\\ build --notes Fixture\\ notes --prerelease/,
  );
});

test('preview variant defaults to a -preview tag', (t) => {
  const f = fixture(t);
  const result = f.run(['--variant', 'preview']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Tag: companion-v3\.4\.5-preview\n/);
});

test('rejects a missing APK, a non-.apk file, bad variants, and unknown flags', (t) => {
  const f = fixture(t);
  const missing = f.run(['--apk', path.join(f.root, 'nope.apk')]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /APK not found/);

  const aab = path.join(f.root, 'build.aab');
  writeFileSync(aab, 'bundle');
  const wrongType = f.run(['--apk', aab, '--execute']);
  assert.equal(wrongType.status, 1);
  assert.match(wrongType.stderr, /--apk must point to a \.apk file/);

  const variant = f.run(['--variant', 'development']);
  assert.equal(variant.status, 1);
  assert.match(variant.stderr, /unsupported variant 'development'/);

  const unknown = f.run(['--bogus']);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /unknown option '--bogus'/);
  assert.deepEqual(f.calls(), []);
});

test('execute with --apk uploads the local file renamed to farmslot-companion.apk', (t) => {
  const f = fixture(t);
  const local = path.join(f.root, 'app-release.apk');
  writeFileSync(local, 'local-apk-bytes');
  const result = f.run(['--apk', local, '--execute']);
  assert.equal(result.status, 0, result.stderr);
  const calls = f.calls();
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.bin, 'keys-run');
  assert.deepEqual(call.args.slice(0, 6), [
    'GH_TOKEN=GITHUB_TOKEN_DEEEED',
    '--',
    'gh',
    'release',
    'create',
    'companion-v3.4.5',
  ]);
  assert.equal(call.assetName, 'farmslot-companion.apk');
  assert.equal(call.assetBytes, 'local-apk-bytes');
  assert.ok(call.args.includes('deeeed/farmslot'));
});

test('execute without --apk downloads the latest finished EAS APK build', (t) => {
  const f = fixture(t);
  const result = f.run(['--execute']);
  assert.equal(result.status, 0, result.stderr);
  const [list, release] = f.calls();
  assert.equal(list.bin, 'eas');
  assert.ok(list.args.includes('build:list'));
  assert.equal(release.assetName, 'farmslot-companion.apk');
  assert.equal(release.assetBytes, 'eas-apk-bytes');
});

test('execute without --apk fails clearly when no finished APK build exists', (t) => {
  const f = fixture(t);
  const result = f.run(['--execute'], { APK_TEST_NO_BUILD: '1' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no finished production_apk APK build found/);
  assert.deepEqual(
    f.calls().map((call) => call.bin),
    ['eas'],
  );
});
