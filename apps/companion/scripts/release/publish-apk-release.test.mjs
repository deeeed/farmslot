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

// The real script runs against a real git remote; only eas (read-only build:view) and keys-run
// (the publisher) are stubbed.
function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'companion-apk-release-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, 'apps/companion');
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  cpSync(scripts, path.join(app, 'scripts/release'), { recursive: true });
  const remote = path.join(root, 'remote');
  const git = (...args) => {
    const result = spawnSync(
      'git',
      ['-C', remote, '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'T',
          GIT_AUTHOR_EMAIL: 't@example.invalid',
          GIT_COMMITTER_NAME: 'T',
          GIT_COMMITTER_EMAIL: 't@example.invalid',
        },
      },
    );
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  };
  mkdirSync(remote);
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'built');
  const commit = git('rev-parse', 'HEAD');
  git('commit', '-q', '--allow-empty', '-m', 'later');
  const later = git('rev-parse', 'HEAD');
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
      gitCommitHash: commit,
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
      // The script reads tags from the release repository's GitHub URL; git redirects it here.
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${remote}.insteadOf`,
      GIT_CONFIG_VALUE_0: 'https://github.com/deeeed/farmslot.git',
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
  return { root, run, calls, git, commit, later };
}

test('dry run takes the tag and target from the EAS build and only reads EAS', (t) => {
  const f = fixture(t);
  const result = f.run(['--build-id', 'build-1']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /DRY RUN/);
  assert.match(result.stdout, /Tag: companion-v0\.42\.1\n/);
  assert.match(result.stdout, new RegExp(`Target: ${f.commit}\\n`));
  assert.match(
    result.stdout,
    new RegExp(
      `keys-run GH_TOKEN=GITHUB_TOKEN_DEEEED -- gh release create companion-v0\\.42\\.1 .*farmslot-companion\\.apk --repo deeeed/farmslot --target ${f.commit}`,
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

test('rejects bad flags before calling any tool', (t) => {
  const f = fixture(t);
  const cases = [
    [[], /--build-id <eas-build-id> is required/],
    [['--apk', 'app.apk', '--execute'], /unknown option '--apk'/],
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
  assert.equal(release.args[release.args.indexOf('--target') + 1], f.commit);
});

test('refuses a tag that already points at another commit', (t) => {
  const f = fixture(t);
  f.git('tag', 'companion-v0.42.1', f.later);
  const result = f.run(['--build-id', 'b', '--execute']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, new RegExp(`tag companion-v0\\.42\\.1 already points at ${f.later}`));
  assert.ok(f.calls().every((call) => call.bin === 'eas'));
});

test('reuses a tag, lightweight or annotated, that already points at the build commit', (t) => {
  const f = fixture(t);
  f.git('tag', 'companion-v0.42.1', f.commit);
  f.git('tag', '-a', '-m', 'annotated', 'companion-v0.42.1-preview', f.commit);
  assert.equal(f.run(['--build-id', 'b']).status, 0);
  const preview = f.run(['--build-id', 'b', '--variant', 'preview'], {
    buildProfile: 'preview_apk',
  });
  assert.equal(preview.status, 0, preview.stderr);
  f.git('tag', '-a', '-m', 'annotated', 'companion-v0.42.2', f.later);
  const moved = f.run(['--build-id', 'b'], { appVersion: '0.42.2' });
  assert.equal(moved.status, 1);
  assert.match(moved.stderr, /already points at/);
});
