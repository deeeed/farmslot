// Delivers the gateway's verified Skills snapshot bundle (`checkout/` + `receipt.json`) to an
// execution node. The gateway imports `bundleDigest`; the node runs this whole file as an inline
// program (services/gateway/src/host-services/node-program.ts), so it uses Node builtins only.
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const MAX_BUNDLE_ENTRIES = 100_000;
const MAX_BUNDLE_BYTES = 512 * 1024 * 1024;

/**
 * Digest of every entry in a bundle, `.git` and permission bits included, so equal digests mean the
 * node holds the bytes and modes the gateway verified. An entry that is not read-only is refused.
 */
export async function bundleDigest(root) {
  const hash = createHash('sha256').update('skills-bundle-v1\n');
  let entries = 0;
  let bytes = 0;
  const add = (...fields) => hash.update(`${JSON.stringify(fields)}\n`);
  const walk = async (relative) => {
    const full = path.join(root, relative);
    const info = await lstat(full);
    const mode = info.mode & 0o777;
    if (!info.isSymbolicLink() && mode & ~0o500)
      throw new Error(
        `Skills snapshot bundle ${root} is stale or mutated (${relative || '.'} has mode ${mode.toString(8)}); remove the corrupted bundle and retry.`,
      );
    entries += 1;
    if (info.isFile()) bytes += info.size;
    if (entries > MAX_BUNDLE_ENTRIES || bytes > MAX_BUNDLE_BYTES)
      throw new Error(`Skills snapshot bundle ${root} exceeds the node delivery limit.`);
    if (info.isDirectory()) {
      add('dir', relative, mode);
      for (const name of (await readdir(full)).sort()) await walk(path.posix.join(relative, name));
    } else if (info.isFile()) {
      const content = await readFile(full);
      add('file', relative, mode, createHash('sha256').update(content).digest('hex'));
    } else if (info.isSymbolicLink()) {
      const target = await readlink(full);
      if (path.isAbsolute(target))
        throw new Error(`Skills snapshot link ${relative} is absolute; it cannot move to a node.`);
      add('link', relative, target);
    } else throw new Error(`Skills snapshot entry ${relative} has an unsupported type.`);
  };
  await walk('');
  return hash.digest('hex');
}

const expandHome = (value) =>
  value === '~' || value.startsWith('~/') ? path.join(os.homedir(), value.slice(1)) : value;

const missing = (error) => {
  if (error.code === 'ENOENT') return null;
  throw error;
};

const within = (root, candidate) => candidate === root || candidate.startsWith(root + path.sep);

async function removeProtected(target) {
  const info = await lstat(target).catch(missing);
  if (info?.isDirectory()) {
    await chmod(target, 0o700);
    for (const entry of await readdir(target, { withFileTypes: true }))
      if (entry.isDirectory()) await removeProtected(path.join(target, entry.name));
  }
  await rm(target, { recursive: true, force: true });
}

async function snapshotsRoot(cacheRoot) {
  const root = path.join(expandHome(cacheRoot), 'skills-overrides');
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await lstat(root)).isDirectory())
    throw new Error(`Skills snapshot cache root ${root} is not a directory.`);
  await chmod(root, 0o700);
  return realpath(root);
}

async function inspect(root, request) {
  const bundle = path.join(root, request.name);
  const slotPath = path.resolve(expandHome(request.slotRepo));
  const slotRepo = (await realpath(slotPath).catch(missing)) ?? slotPath;
  if (within(slotRepo, bundle) || within(bundle, slotRepo))
    throw new Error(`Skills snapshot ${bundle} overlaps slot checkout ${slotRepo}.`);
  if (!(await lstat(bundle).catch(missing))) return { state: 'missing' };
  const stale = (reason) =>
    new Error(
      `Skills snapshot ${bundle} is stale or mutated (${reason}); remove the corrupted bundle and retry.`,
    );
  const digest = await bundleDigest(bundle);
  if (digest !== request.bundleDigest) throw stale(`bundle digest ${digest}`);
  const receipt = JSON.parse(await readFile(path.join(bundle, 'receipt.json'), 'utf8'));
  if (receipt.digest !== request.digest || receipt.resolvedSha !== request.resolvedSha)
    throw stale('receipt does not match the run binding');
  return { state: 'valid', checkoutPath: path.join(bundle, 'checkout') };
}

async function publish(root, request) {
  const staging = path.join(root, path.basename(request.archive, '.tgz'));
  try {
    await mkdir(staging, { mode: 0o700 });
    await promisify(execFile)('tar', ['-xpzf', request.archive, '-C', staging]);
    await chmod(staging, 0o500);
    const digest = await bundleDigest(staging);
    if (digest !== request.bundleDigest)
      throw new Error(`Delivered Skills snapshot failed verification (bundle digest ${digest}).`);
    await rename(staging, path.join(root, request.name)).catch((error) => {
      // Another delivery published this name first. The inspection below decides whether it is valid.
      if (!['EEXIST', 'ENOTEMPTY', 'EACCES'].includes(error.code)) throw error;
    });
  } finally {
    await removeProtected(staging);
    await rm(request.archive, { force: true });
  }
  return inspect(root, request);
}

export async function main(request) {
  const root = await snapshotsRoot(request.cacheRoot);
  if (request.action === 'inspect') {
    const found = await inspect(root, request);
    return found.state === 'valid'
      ? found
      : { ...found, archive: path.join(root, `.tmp-${request.name}-${randomUUID()}.tgz`) };
  }
  if (path.dirname(request.archive) !== root || !path.basename(request.archive).startsWith('.tmp-'))
    throw new Error(`Skills snapshot archive ${request.archive} is outside ${root}.`);
  if (request.action === 'publish') return publish(root, request);
  await rm(request.archive, { force: true });
  return { state: 'missing' };
}
