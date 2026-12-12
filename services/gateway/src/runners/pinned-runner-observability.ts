import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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

function copyMatches(root: string, files: readonly PinnedSupportFile[]): boolean {
  try {
    return files.every((file) => {
      const target = path.join(root, file.relativePath);
      return (
        (statSync(target).mode & 0o777) === file.mode &&
        readFileSync(target).equals(Buffer.from(file.contentBase64, 'base64'))
      );
    });
  } catch (error) {
    // A missing or unreadable copy is rewritten below.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Write the runner support files the gateway read at start to `<cache>/runner-observability/
 * <hash>`, once, and return that directory. A checkout or pull under the running gateway then
 * cannot change what its local runners install. An existing copy is reused only when it matches.
 */
export function pinSupportFiles(
  hash: string,
  files: readonly PinnedSupportFile[],
  cacheRoot = currentFarmPaths('gateway').state.cache,
): string {
  const root = path.join(cacheRoot, 'runner-observability', hash);
  if (copyMatches(root, files)) return root;
  mkdirSync(path.dirname(root), { recursive: true });
  const incoming = mkdtempSync(`${root}.incoming-`);
  try {
    for (const file of files) {
      const target = path.join(incoming, file.relativePath);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, Buffer.from(file.contentBase64, 'base64'));
      chmodSync(target, file.mode);
    }
    // Only a stale or partial copy reaches here: nothing can be running from it.
    rmSync(root, { recursive: true, force: true });
    renameSync(incoming, root);
  } finally {
    rmSync(incoming, { recursive: true, force: true });
  }
  return root;
}

/** True for the checkout the gateway runs from, under any of its names. */
export function isGatewayCheckout(dir: string, gatewaySource: string): boolean {
  const resolved = path.resolve(dir);
  return [gatewaySource, farmslotRoot(), currentFarmPaths('gateway').code.checkout].some(
    (checkout) => path.resolve(checkout) === resolved,
  );
}

/** Local slots share the gateway's machine; node-linked slots run through their node. */
export function slotIsGatewayLocal(vars: { host?: string; machine: string }): boolean {
  return isLocal(vars.host, vars.machine) && !usesNodeLink(vars.machine);
}

/** The node support files with the pinned runner support bytes in place of the checkout's. */
export function withPinnedSupportFiles(
  files: readonly NodeSupportFile[],
  pinned: readonly PinnedSupportFile[],
): NodeSupportFile[] {
  const replacements = new Map(
    pinned.map((file): [string, NodeSupportFile] => {
      const content = Buffer.from(file.contentBase64, 'base64');
      return [
        file.relativePath,
        {
          ...file,
          sha256: createHash('sha256').update(content).digest('hex'),
          size: content.length,
        },
      ];
    }),
  );
  const result = files.map((file) => replacements.get(file.relativePath) ?? file);
  const present = new Set(files.map((file) => file.relativePath));
  for (const [relativePath, file] of replacements)
    if (!present.has(relativePath)) result.push(file);
  return result;
}
