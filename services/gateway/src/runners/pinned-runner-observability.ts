import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { isLocal } from '../core/locality.js';
import { usesNodeLink } from '../fleet/node-link-policy.js';
import type { NodeSupportFile } from '../node-support/files.js';
import { farmslotRoot } from '../projects/repo-root.js';

export interface PinnedSupportFile {
  relativePath: string;
  contentBase64: string;
  mode: number;
}

/** Each copied file's status when its content was last compared. */
const verified = new Map<string, string>();

/** A file is read again only after its status changed; any write or chmod moves its ctime. */
function fileMatches(target: string, contentBase64: string, mode: number): boolean {
  try {
    const { ino, size, mode: actual, mtimeMs, ctimeMs } = statSync(target);
    const status = [ino, size, actual, mtimeMs, ctimeMs].join(':');
    if (verified.get(target) === status) return true;
    const matches =
      (actual & 0o777) === mode &&
      readFileSync(target).equals(Buffer.from(contentBase64, 'base64'));
    if (matches) verified.set(target, status);
    return matches;
  } catch (error) {
    // A missing file is written by the caller.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Make `<cache>/runner-observability/<hash>` hold the runner support files the gateway read at
 * start, and return it. A checkout or pull under the running gateway then cannot change what its
 * local runners install. Only a missing or changed file is written, by a rename over its path:
 * nothing is removed, so a reader never sees a gap and concurrent writers of the same hash
 * converge on the same bytes.
 */
export function pinSupportFiles(
  hash: string,
  files: readonly PinnedSupportFile[],
  cacheRoot = currentFarmPaths('gateway').state.cache,
): string {
  const root = path.join(cacheRoot, 'runner-observability', hash);
  for (const file of files) {
    const target = path.join(root, file.relativePath);
    if (fileMatches(target, file.contentBase64, file.mode)) continue;
    mkdirSync(path.dirname(target), { recursive: true });
    const incoming = `${target}.${randomUUID()}.incoming`;
    try {
      writeFileSync(incoming, file.contentBase64, 'base64');
      chmodSync(incoming, file.mode);
      renameSync(incoming, target);
    } finally {
      rmSync(incoming, { force: true });
    }
  }
  // Real path: the Pi helper runs as a program only when its argument is its own module path.
  return realpathSync(root);
}

/** True for the checkout the gateway runs from, under any of its names. */
export function isGatewayCheckout(dir: string, gatewaySource: string): boolean {
  const resolved = path.resolve(dir);
  const is = (checkout: string) => path.resolve(checkout) === resolved;
  return is(gatewaySource) || is(currentFarmPaths('gateway').code.checkout) || is(farmslotRoot());
}

/** Local slots share the gateway's machine; node-linked slots run through their node. */
export function slotIsGatewayLocal(vars: { host?: string; machine: string }): boolean {
  return isLocal(vars.host, vars.machine) && !usesNodeLink(vars.machine);
}

/**
 * The pinned files these support paths cover (a file itself, or everything under a directory), as
 * bundle entries by path. A bundle ships them in place of the checkout's, which are not read.
 */
export function pinnedSupportFilesUnder(
  supportPaths: readonly string[],
  pinned: readonly PinnedSupportFile[],
): Map<string, NodeSupportFile> {
  const covered = pinned.filter(({ relativePath }) =>
    supportPaths.some(
      (supportPath) => relativePath === supportPath || relativePath.startsWith(`${supportPath}/`),
    ),
  );
  return new Map(
    covered.map((file) => {
      const content = Buffer.from(file.contentBase64, 'base64');
      const sha256 = createHash('sha256').update(content).digest('hex');
      return [file.relativePath, { ...file, sha256, size: content.length }];
    }),
  );
}
