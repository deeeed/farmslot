// Fetches the libghostty-vt binaries that modules/t3-terminal links. They are not in Git.
// The podspec, Gradle and the EAS pre-install hook run this; `yarn install` never does.
// Every file is checked by SHA-256, on download and again on each native build.
//
// Usage: node scripts/install-ghostty-prebuilts.mjs [ios] [android]   (default: both)
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const T3CODE = '0bee2e3f2c97c69f42378a0a1f344b17f18e0871';
const JNI_LIBS = 'android/src/main/jniLibs';
const t3codeLibrary = (abi, sha256) => ({
  platforms: ['android'],
  url: `https://raw.githubusercontent.com/pingdotgg/t3code/${T3CODE}/apps/mobile/modules/t3-terminal/${JNI_LIBS}/${abi}/libghostty-vt.so`,
  sha256,
  target: `${JNI_LIBS}/${abi}/libghostty-vt.so`,
});

export const PREBUILTS = [
  {
    // Android compiles against the C headers in this archive.
    platforms: ['ios', 'android'],
    url: 'https://release.files.ghostty.org/libghostty-vt/1.0.2/ghostty-vt-1.0.2.xcframework.zip',
    sha256: '15477209ce86ad1c944f217e925c84acf796ecc51aba7a935aaa1a7769890bd6',
    target: 'Vendor/libghostty-vt/ghostty-vt.xcframework',
    /** Digest of the unpacked folder without its macOS library, see `stripMacos`. */
    treeSha256: 'db33f7bbc0b119d4c935e3fffc74b1af5f1d0f5a5edbaef49404d99edf20e956',
  },
  t3codeLibrary('arm64-v8a', '7edf957f50a9942b902470797981bbbab890dbc097d0e7a67dfbd8d29bde8988'),
  t3codeLibrary('armeabi-v7a', '0b25e0e702d84e9b4316b03fc3b41264dffbe75adb097fda9f82867699fd927e'),
];

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** One digest over every file's path and contents, so an added, missing or edited file shows. */
export function treeSha256(root) {
  const digest = createHash('sha256');
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .map((file) => [path.relative(root, file).split(path.sep).join('/'), file])
    .sort(([a], [b]) => (a < b ? -1 : 1));
  for (const [name, file] of files) digest.update(`${name}\0${sha256(readFileSync(file))}\n`);
  return digest.digest('hex');
}

/**
 * Removes the macOS library, which Companion never links. Its file name differs from the iOS ones,
 * and CocoaPods refuses an XCFramework whose static libraries have different names.
 * Edits the plist as text because Android builds run this on Linux, which has no `plutil`.
 */
export function stripMacos(xcframework) {
  const plist = path.join(xcframework, 'Info.plist');
  const slices = [];
  const stripped = readFileSync(plist, 'utf8').replace(
    // A dict with no dict inside it, so one library and never the whole plist.
    /[ \t]*<dict>(?:(?!<dict>)[\s\S])*?<\/dict>\n/g,
    (library) => {
      if (!/<key>SupportedPlatform<\/key>\s*<string>macos<\/string>/.test(library)) return library;
      slices.push(/<key>LibraryIdentifier<\/key>\s*<string>([\w-]+)<\/string>/.exec(library)[1]);
      return '';
    },
  );
  if (slices.length === 0) throw new Error(`No macOS library in ${plist}`);
  writeFileSync(plist, stripped);
  for (const slice of slices) rmSync(path.join(xcframework, slice), { recursive: true });
}

function installed(prebuilt, target) {
  if (!existsSync(target)) return false;
  return prebuilt.treeSha256
    ? treeSha256(target) === prebuilt.treeSha256
    : sha256(readFileSync(target)) === prebuilt.sha256;
}

async function download(url) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      // A dropped connection is worth another try; a wrong checksum, checked later, is not.
      if (attempt === 3) throw new Error(`Could not download ${url}`, { cause: error });
    }
  }
}

function assertSha256(actual, expected, what) {
  if (actual !== expected) {
    throw new Error(`SHA-256 mismatch for ${what}\n  expected ${expected}\n  received ${actual}`);
  }
}

async function install(prebuilt, target) {
  const bytes = await download(prebuilt.url);
  assertSha256(sha256(bytes), prebuilt.sha256, prebuilt.url);
  mkdirSync(path.dirname(target), { recursive: true });
  // Next to the target, so the final rename is atomic and a failure leaves nothing to link.
  const scratch = mkdtempSync(path.join(path.dirname(target), '.ghostty-'));
  try {
    const fetched = path.join(scratch, 'download');
    writeFileSync(fetched, bytes);
    let ready = fetched;
    if (prebuilt.treeSha256) {
      const unzip = spawnSync('unzip', ['-q', fetched, '-d', scratch], { stdio: 'inherit' });
      if (unzip.error) throw unzip.error;
      if (unzip.status !== 0) throw new Error(`unzip failed for ${prebuilt.url}`);
      ready = path.join(scratch, path.basename(target));
      stripMacos(ready);
      assertSha256(treeSha256(ready), prebuilt.treeSha256, `the files kept from ${prebuilt.url}`);
    }
    rmSync(target, { recursive: true, force: true });
    renameSync(ready, target);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function installPrebuilts({ moduleDir, platforms, prebuilts = PREBUILTS }) {
  for (const prebuilt of prebuilts) {
    if (!prebuilt.platforms.some((platform) => platforms.includes(platform))) continue;
    const target = path.join(moduleDir, prebuilt.target);
    if (installed(prebuilt, target)) continue;
    console.log(`[ghostty] Fetching ${prebuilt.url}`);
    await install(prebuilt, target);
    console.log(`[ghostty] Verified and installed ${prebuilt.target}`);
  }
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(self)) {
  const platforms = process.argv.length > 2 ? process.argv.slice(2) : ['ios', 'android'];
  const unknown = platforms.filter((platform) => !['ios', 'android'].includes(platform));
  if (unknown.length > 0) throw new Error(`Unknown platform: ${unknown.join(', ')}`);
  const moduleDir = path.resolve(path.dirname(self), '../modules/t3-terminal');
  await installPrebuilts({ moduleDir, platforms });
}
