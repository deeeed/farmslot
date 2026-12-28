// Checks on the running app and on the app unpacked from an update.
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, mkdir, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const TEAM_ID_RE = /^[A-Z0-9]{10}$/;

/** `/Applications/Farmslot.app` for `/Applications/Farmslot.app/Contents/MacOS/Farmslot`. */
export function bundlePathFromExecutable(executable) {
  const contents = dirname(dirname(executable));
  const bundle = dirname(contents);
  const inBundle =
    basename(dirname(executable)) === 'MacOS' &&
    basename(contents) === 'Contents' &&
    bundle.endsWith('.app');
  return inBundle ? bundle : null;
}

/** Where to install an update, or the reason this copy of the app cannot replace itself. */
export async function inspectInstallTarget({ executable, isPackaged, development = false }) {
  const blocked = (reason) => ({ path: null, reason });
  if (process.platform !== 'darwin') return blocked('In-app updates are available on macOS only.');
  const found = bundlePathFromExecutable(executable);
  if (!isPackaged || development || !found) {
    return blocked('This is a development build. In-app updates need the installed release app.');
  }
  if (found.includes('/AppTranslocation/')) {
    return blocked(
      'macOS is running Farmslot from a temporary read-only copy. Move Farmslot to Applications in Finder and reopen it.',
    );
  }
  try {
    const path = await realpath(found);
    await access(path, constants.W_OK);
    await access(dirname(path), constants.W_OK);
    return { path, reason: null };
  } catch (error) {
    if (error.code === 'EROFS') {
      return blocked(
        'Farmslot is running from a read-only disk, such as its disk image. Move it to Applications and reopen it.',
      );
    }
    if (error.code === 'EACCES' || error.code === 'EPERM') {
      return blocked(`Your account cannot change ${dirname(found)}, where Farmslot is installed.`);
    }
    throw error;
  }
}

/** The Team ID an app is signed with, or null for an unsigned or ad-hoc signed app. */
export async function readTeamId(app) {
  let output;
  try {
    output = (await run('/usr/bin/codesign', ['--display', '--verbose=2', app])).stderr;
  } catch (error) {
    if (/code object is not signed at all/.test(error.stderr ?? '')) return null;
    throw new Error(`Could not read the signature of ${basename(app)}.`, { cause: error });
  }
  const team = /^TeamIdentifier=(.+)$/m.exec(output)?.[1];
  if (!team || team === 'not set') return null;
  if (!TEAM_ID_RE.test(team)) throw new Error(`${basename(app)} has an invalid Team ID.`);
  return team;
}

/**
 * A code requirement that only the team's Apple-issued certificates meet. The Team ID that
 * `codesign --display` prints is a claim that any signer can write into a signature.
 */
export function teamRequirement(team) {
  return `anchor apple generic and certificate leaf[subject.OU] = "${team}"`;
}

/** Verify the app's signature, and that the running app's team made it when that one is signed. */
export async function verifySignature(app, runningApp) {
  const team = await readTeamId(runningApp);
  try {
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
  } catch (error) {
    throw new Error('The signature of the update is not valid.', { cause: error });
  }
  if (!team) return null;
  const updateTeam = await readTeamId(app);
  if (updateTeam !== team) {
    throw new Error(`The update is signed by team ${updateTeam ?? 'none'}, not by ${team}.`);
  }
  const requirement = teamRequirement(team);
  try {
    await run('/usr/bin/codesign', ['--verify', '--strict', `-R=${requirement}`, app]);
  } catch (error) {
    throw new Error(`The update is not signed with a certificate of team ${team}.`, {
      cause: error,
    });
  }
  return requirement;
}

export async function readPlistValue(app, key) {
  const plist = join(app, 'Contents/Info.plist');
  const args = ['-extract', key, 'raw', '-o', '-', plist];
  return (await run('/usr/bin/plutil', args)).stdout.trim();
}

/** The update must be the promised version of the same app. */
export async function verifyIdentity(app, runningApp, version) {
  const found = await readPlistValue(app, 'CFBundleShortVersionString');
  if (found !== version) throw new Error(`The update contains version ${found}, not ${version}.`);
  const [id, runningId] = await Promise.all(
    [app, runningApp].map((path) => readPlistValue(path, 'CFBundleIdentifier')),
  );
  if (id !== runningId) throw new Error(`The update contains ${id}, not ${runningId}.`);
}

/** Unpack `zip` into the new directory `directory` and return the one app inside. */
export async function extractApp(zip, directory) {
  await mkdir(directory, { mode: 0o700 });
  await run('/usr/bin/ditto', ['-x', '-k', zip, directory]);
  const apps = (await readdir(directory)).filter((name) => name.endsWith('.app'));
  if (apps.length !== 1) throw new Error('The update must contain exactly one app.');
  const app = join(directory, apps[0]);
  if (!(await lstat(app)).isDirectory()) throw new Error('The app in the update is not a folder.');
  return app;
}
