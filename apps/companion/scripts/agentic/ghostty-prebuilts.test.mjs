import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  installPrebuilts,
  PREBUILTS,
  stripMacos,
  treeSha256,
} from '../install-ghostty-prebuilts.mjs';

const appDir = fileURLToPath(new URL('../..', import.meta.url));
const vendored = path.join(appDir, 'modules/t3-terminal');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const dataUrl = (bytes) => `data:application/octet-stream;base64,${bytes.toString('base64')}`;
// demo.xcframework holding Info.plist, ios/vt.h and macos/vt.h.
const ARCHIVE = Buffer.from(
  'UEsDBAoAAAAAAOorIV4AAAAAAAAAAAAAAAARAAAAZGVtby54Y2ZyYW1ld29yay9QSwMECgAAAAAA6ishXgAAAAAAAAAAAAAAABcAAABkZW1vLnhjZnJhbWV3b3JrL21hY29zL1BLAwQKAAAAAADqKyFe+UgslAYAAAAGAAAAGwAAAGRlbW8ueGNmcmFtZXdvcmsvbWFjb3MvdnQuaHVudXNlZFBLAwQKAAAAAADqKyFeAAAAAAAAAAAAAAAAFQAAAGRlbW8ueGNmcmFtZXdvcmsvaW9zL1BLAwQKAAAAAADqKyFewahybgYAAAAGAAAAGQAAAGRlbW8ueGNmcmFtZXdvcmsvaW9zL3Z0LmhoZWFkZXJQSwMEFAAAAAgA6ishXgV9KfOvAAAAGAIAABsAAABkZW1vLnhjZnJhbWV3b3JrL0luZm8ucGxpc3TNks8KgkAQxs/6FOEDtAXRaVvwGHQIeoJxXWtodWV2FHz7NFvNQ1C3bvPv+818MLK26HnVGvLoqkOyXW8SFcscNas4knfTqbQFtJBZc8KMgNB4KYZ63wYiGIIoCKJRMk52x9xUjAUaCoq+75mwuqoStOtBr2xSXpq6dsQmT0nfkI3mhuaF0dvKGQVU7ndLlJjHltizBS4clV8cJEUw9bs7/C9v+MHZxAoVKZ7/oOIHUEsBAh4DCgAAAAAA6ishXgAAAAAAAAAAAAAAABEAAAAAAAAAAAAQAMBBAAAAAGRlbW8ueGNmcmFtZXdvcmsvUEsBAh4DCgAAAAAA6ishXgAAAAAAAAAAAAAAABcAAAAAAAAAAAAQAMBBLwAAAGRlbW8ueGNmcmFtZXdvcmsvbWFjb3MvUEsBAh4DCgAAAAAA6ishXvlILJQGAAAABgAAABsAAAAAAAAAAQAAAICBZAAAAGRlbW8ueGNmcmFtZXdvcmsvbWFjb3MvdnQuaFBLAQIeAwoAAAAAAOorIV4AAAAAAAAAAAAAAAAVAAAAAAAAAAAAEADAQaMAAABkZW1vLnhjZnJhbWV3b3JrL2lvcy9QSwECHgMKAAAAAADqKyFewahybgYAAAAGAAAAGQAAAAAAAAABAAAAgIHWAAAAZGVtby54Y2ZyYW1ld29yay9pb3MvdnQuaFBLAQIeAxQAAAAIAOorIV4FfSnzrwAAABgCAAAbAAAAAAAAAAEAAACAgRMBAABkZW1vLnhjZnJhbWV3b3JrL0luZm8ucGxpc3RQSwUGAAAAAAYABgCgAQAA+wEAAAAA',
  'base64',
);
const LIBRARY = Buffer.from('library');
const library = (platform) => `\t\t<dict>
\t\t\t<key>LibraryIdentifier</key>
\t\t\t<string>${platform}</string>
\t\t\t<key>SupportedArchitectures</key>
\t\t\t<array>
\t\t\t\t<string>arm64</string>
\t\t\t</array>
\t\t\t<key>SupportedPlatform</key>
\t\t\t<string>${platform}</string>
\t\t</dict>
`;
const plist = (...platforms) => `<plist version="1.0">
<dict>
\t<key>AvailableLibraries</key>
\t<array>
${platforms.map(library).join('')}\t</array>
</dict>
</plist>
`;

function fixture(t) {
  const moduleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-ghostty-'));
  t.after(() => fs.rmSync(moduleDir, { recursive: true, force: true }));
  const expected = path.join(moduleDir, 'expected');
  fs.mkdirSync(path.join(expected, 'ios'), { recursive: true });
  fs.writeFileSync(path.join(expected, 'Info.plist'), plist('ios'));
  fs.writeFileSync(path.join(expected, 'ios/vt.h'), 'header');
  const prebuilts = [
    {
      platforms: ['ios', 'android'],
      url: dataUrl(ARCHIVE),
      sha256: sha256(ARCHIVE),
      target: 'Vendor/demo.xcframework',
      treeSha256: treeSha256(expected),
    },
    {
      platforms: ['android'],
      url: dataUrl(LIBRARY),
      sha256: sha256(LIBRARY),
      target: 'jniLibs/arm64-v8a/demo.so',
    },
  ];
  return {
    prebuilts,
    install: (platforms) => installPrebuilts({ moduleDir, platforms, prebuilts }),
    file: (name) => path.join(moduleDir, name),
  };
}

test('installs the files whose SHA-256 matches, for the requested platform only', async (t) => {
  const f = fixture(t);
  await f.install(['ios']);
  assert.equal(fs.readFileSync(f.file('Vendor/demo.xcframework/ios/vt.h'), 'utf8'), 'header');
  assert.equal(fs.existsSync(f.file('jniLibs')), false, 'iOS fetches no Android library');
  await f.install(['android']);
  assert.deepEqual(fs.readFileSync(f.file('jniLibs/arm64-v8a/demo.so')), LIBRARY);
  assert.deepEqual(fs.readdirSync(f.file('Vendor')), ['demo.xcframework'], 'no scratch files left');
});

test('drops the macOS library and its plist entry, and keeps the iOS ones', async (t) => {
  const f = fixture(t);
  await f.install(['ios']);
  const installed = f.file('Vendor/demo.xcframework');
  assert.deepEqual(fs.readdirSync(installed).sort(), ['Info.plist', 'ios']);
  assert.equal(fs.readFileSync(path.join(installed, 'Info.plist'), 'utf8'), plist('ios'));
  assert.throws(() => stripMacos(installed), /No macOS library/, 'a changed archive is noticed');

  f.prebuilts[0].treeSha256 = sha256('other');
  await assert.rejects(f.install(['ios']), /SHA-256 mismatch for the files kept from/);
});

test('refuses a download whose SHA-256 differs and leaves nothing to link', async (t) => {
  const f = fixture(t);
  for (const prebuilt of f.prebuilts) prebuilt.url = dataUrl(Buffer.from('tampered'));
  await assert.rejects(f.install(['ios']), /SHA-256 mismatch/);
  assert.equal(fs.existsSync(f.file('Vendor/demo.xcframework')), false);
  f.prebuilts.shift();
  await assert.rejects(f.install(['android']), /SHA-256 mismatch/);
  assert.equal(fs.existsSync(f.file('jniLibs/arm64-v8a/demo.so')), false);
});

test('verifies installed files again and replaces edited ones', async (t) => {
  const f = fixture(t);
  await f.install(['android']);
  const urls = f.prebuilts.map((prebuilt) => prebuilt.url);
  for (const prebuilt of f.prebuilts) prebuilt.url = 'data:broken';
  await f.install(['android']);

  fs.writeFileSync(f.file('Vendor/demo.xcframework/ios/vt.h'), 'edited');
  fs.writeFileSync(f.file('jniLibs/arm64-v8a/demo.so'), 'edited');
  await assert.rejects(f.install(['android']), /Could not download/, 'edited files never pass');
  f.prebuilts.forEach((prebuilt, index) => (prebuilt.url = urls[index]));
  await f.install(['android']);
  assert.equal(fs.readFileSync(f.file('Vendor/demo.xcframework/ios/vt.h'), 'utf8'), 'header');
  assert.deepEqual(fs.readFileSync(f.file('jniLibs/arm64-v8a/demo.so')), LIBRARY);
});

test('pins every real download to a SHA-256 and an immutable address', () => {
  assert.deepEqual(
    PREBUILTS.map(({ target }) => target),
    [
      'Vendor/libghostty-vt/ghostty-vt.xcframework',
      'android/src/main/jniLibs/arm64-v8a/libghostty-vt.so',
      'android/src/main/jniLibs/armeabi-v7a/libghostty-vt.so',
    ],
  );
  for (const prebuilt of PREBUILTS) {
    assert.match(prebuilt.sha256, /^[0-9a-f]{64}$/);
    assert.match(
      prebuilt.url,
      /^https:\/\/.+(\/1\.0\.2\/|\/0bee2e3f2c97c69f42378a0a1f344b17f18e0871\/)/,
    );
  }
});

test('Pods, Gradle and EAS run the installer; yarn install does not', () => {
  const read = (name) => fs.readFileSync(path.join(appDir, name), 'utf8');
  for (const name of [
    'modules/t3-terminal/T3TerminalNative.podspec',
    'modules/t3-terminal/android/build.gradle',
    'scripts/eas-build-pre-install.sh',
    // Reused Pods never evaluate the podspec again.
    'scripts/agentic/run-ios.sh',
  ])
    assert.match(read(name), /install-ghostty-prebuilts\.mjs/, name);
  for (const name of ['package.json', 'modules/t3-terminal/package.json']) {
    const { scripts = {} } = JSON.parse(read(name));
    for (const hook of ['preinstall', 'install', 'postinstall', 'prepare'])
      assert.equal(scripts[hook], undefined, `${name} ${hook}`);
  }
});

test('an x86-only Android build packages no library from the ignored folder', () => {
  // Commented-out code does not count.
  const gradle = fs
    .readFileSync(path.join(vendored, 'android/build.gradle'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  assert.match(gradle, /def terminalAbis = \['arm64-v8a', 'armeabi-v7a'\]/);
  assert.match(gradle, /if \(!terminalAbis\) \{\s+sourceSets\.main\.jniLibs\.srcDirs = \[\]\s+\}/);
});

test('Git holds the licenses and upstream notes, and no binary', () => {
  const git = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '.'], {
    cwd: vendored,
    encoding: 'utf8',
  });
  assert.equal(git.status, 0, git.stderr);
  const files = git.stdout.trim().split('\n');
  for (const name of ['LICENSE', 'LICENSE.ghostty', 'UPSTREAM.md', 'THIRD_PARTY_NOTICES.md'])
    assert.ok(files.includes(name), name);
  assert.deepEqual(
    files.filter((name) => /\.(a|so|dylib|zip)$|\.xcframework\//.test(name)),
    [],
  );
  const upstream = fs.readFileSync(path.join(vendored, 'UPSTREAM.md'), 'utf8');
  assert.match(upstream, /0bee2e3f2c97c69f42378a0a1f344b17f18e0871/);
});

test('the native sources never answer a terminal query', () => {
  const sources = fs
    .readdirSync(vendored, { recursive: true })
    .filter((name) => /^(ios|android)\/.*\.(swift|kt|cpp)$/.test(name));
  assert.ok(sources.length > 10);
  for (const name of sources)
    assert.doesNotMatch(
      fs.readFileSync(path.join(vendored, name), 'utf8'),
      /GHOSTTY_TERMINAL_OPT_WRITE_PTY|ghostty_mouse_encoder/,
      name,
    );
});
