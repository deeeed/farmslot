// Content pinning for device builds (ADR-081 §4.2): hash a private copy, install that copy. The
// path the gateway named can change after it was approved; the sealed copy cannot.

import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
} from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

import { DeviceControlRefusal, type PinnedDeviceArtifact } from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

const refused = (message: string) => new DeviceControlRefusal('SEALED_ARTIFACT_REQUIRED', message);

async function fileSha256(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

/** One line per entry, so the same bundle hashes the same wherever it is. */
async function manifestOf(root: string, dir = ''): Promise<string[]> {
  const lines: string[] = [];
  for (const entry of await readdir(path.join(root, dir), { withFileTypes: true })) {
    const relative = path.join(dir, entry.name);
    const full = path.join(root, relative);
    if (entry.isDirectory()) lines.push(...(await manifestOf(root, relative)));
    else if (entry.isSymbolicLink()) {
      const target = await readlink(full);
      const resolved = path.relative(root, path.resolve(path.dirname(full), target));
      if (path.isAbsolute(target) || resolved === '..' || resolved.startsWith(`..${path.sep}`)) {
        throw refused(`the link ${relative} leaves the app bundle.`);
      }
      lines.push(`${relative}\0link:${target}`);
    } else if (entry.isFile()) lines.push(`${relative}\0${await fileSha256(full)}`);
    else throw refused(`${relative} is not a regular file.`);
  }
  return lines;
}

/** Digest of a build file, or of a bundle's sorted `<relative path>\0<sha256>` manifest. */
export async function digestBuild(buildPath: string): Promise<string> {
  if ((await lstat(buildPath)).isDirectory()) {
    const manifest = (await manifestOf(buildPath)).sort();
    return createHash('sha256').update(manifest.join('\n')).digest('hex');
  }
  return fileSha256(buildPath);
}

/** The real path of an absolute `.app` directory (iOS) or `.apk` file (Android). */
export async function resolveBuild(platform: 'ios' | 'android', named: string): Promise<string> {
  if (!path.isAbsolute(named)) throw refused('the build path must be absolute.');
  const build = await realpath(named);
  const info = await stat(build);
  const extension = platform === 'ios' ? '.app' : '.apk';
  const rightKind = platform === 'ios' ? info.isDirectory() : info.isFile();
  if (path.extname(build) !== extension || !rightKind) {
    throw refused(`${platform} installs ${extension} builds only.`);
  }
  return build;
}

/** Runs `install` on a private copy whose digest matches the pin; the copy never outlives it. */
export async function withSealedBuild<T>(
  platform: 'ios' | 'android',
  artifact: PinnedDeviceArtifact,
  install: (sealedPath: string) => Promise<T>,
  stateDir = path.dirname(currentFarmPaths('node').state.nodeLink),
): Promise<T> {
  const build = await resolveBuild(platform, artifact.path);
  const parent = path.join(stateDir, 'device-builds');
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await chmod(parent, 0o700);
  const dir = await mkdtemp(path.join(parent, 'build-'));
  try {
    const sealed = path.join(dir, path.basename(build));
    await cp(build, sealed, {
      recursive: true,
      verbatimSymlinks: true,
      mode: constants.COPYFILE_FICLONE,
    });
    const actual = await digestBuild(sealed);
    if (actual !== artifact.sha256) {
      throw refused(`the build is ${actual}, not the pinned ${artifact.sha256}.`);
    }
    return await install(sealed);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
