#!/usr/bin/env node
// install-cua-driver.mjs: put the pinned CuaDriver.app at <dest>/<executable sha256>/CuaDriver.app.
//
//   node install-cua-driver.mjs --dest <dir> [--pin <file>] [--archive <file>]
//
// Checks the release archive, the executable and the code signature before the app is
// moved into place, so a failed or tampered download never becomes a runnable driver.
// Never runs the driver's own updater. Prints one JSON line.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const DOWNLOAD_TIMEOUT_MS = 8 * 60_000;
const EXECUTABLE = 'CuaDriver.app/Contents/MacOS/cua-driver';

async function sha256(file) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

function verifySignature(app, teamId) {
  execFileSync('/usr/bin/codesign', [
    '--verify',
    '--strict',
    `-R=anchor apple generic and identifier "com.trycua.driver" and certificate leaf[subject.OU] = "${teamId}"`,
    app,
  ]);
}

async function verifyApp(directory, pin) {
  const measured = await sha256(path.join(directory, EXECUTABLE));
  if (measured !== pin.executableSha256)
    throw new Error(`driver executable is ${measured}, the pin says ${pin.executableSha256}`);
  verifySignature(path.join(directory, 'CuaDriver.app'), pin.teamId);
}

async function fetchArchive(pin, file) {
  const response = await fetch(pin.url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok || !response.body)
    throw new Error(`download failed with HTTP ${response.status}: ${pin.url}`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(file, { mode: 0o600 }));
}

async function install({ dest, pin: pinFile, archive }) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64')
    throw new Error('the pinned driver needs a Mac with Apple silicon');
  const pin = JSON.parse(await readFile(pinFile, 'utf8'));
  if (!/^[0-9a-f]{64}$/.test(pin.executableSha256)) throw new Error('the pin is invalid');
  const target = path.join(dest, pin.executableSha256);
  if (existsSync(target)) {
    await verifyApp(target, pin);
    return { installed: false, app: path.join(target, 'CuaDriver.app') };
  }
  const staging = path.join(dest, `.staging-${randomUUID()}`);
  await mkdir(path.join(staging, 'unpacked'), { recursive: true, mode: 0o700 });
  try {
    const source = archive ?? path.join(staging, 'driver.tar.gz');
    if (!archive) await fetchArchive(pin, source);
    const measured = await sha256(source);
    if (measured !== pin.archiveSha256)
      throw new Error(`release archive is ${measured}, the pin says ${pin.archiveSha256}`);
    execFileSync('/usr/bin/tar', [
      '-xzf',
      source,
      '-C',
      path.join(staging, 'unpacked'),
      '--strip-components',
      '1',
    ]);
    const release = path.join(staging, 'release');
    await mkdir(release);
    // Only the app and its license are kept; the standalone CLI has its own identity.
    for (const name of ['CuaDriver.app', 'LICENSE'])
      await rename(path.join(staging, 'unpacked', name), path.join(release, name));
    await verifyApp(release, pin);
    await rename(release, target);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return { installed: true, app: path.join(target, 'CuaDriver.app') };
}

const { values } = parseArgs({
  options: {
    dest: { type: 'string' },
    pin: {
      type: 'string',
      default: fileURLToPath(new URL('./cua-driver.pin.json', import.meta.url)),
    },
    archive: { type: 'string' },
  },
});
if (!values.dest) throw new Error('--dest is required');
try {
  console.log(JSON.stringify(await install({ ...values, dest: path.resolve(values.dest) })));
} catch (error) {
  console.error(`install-cua-driver: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
