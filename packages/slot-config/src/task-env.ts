// How a task process's environment is chosen: its CLI and the NODE_OPTIONS it starts with.
import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import { isRecord } from '@farmslot/protocol';
import type { FarmPaths } from '@farmslot/protocol/node/farm-paths';

const PRELOAD_FLAGS = new Set(['--import', '--require', '-r', '--loader', '--experimental-loader']);
/**
 * NODE_OPTIONS without its module preloads: the flags above, as `--flag value` or
 * `--flag=value`, tokenized as node reads NODE_OPTIONS.
 */
export function withoutPreloads(options: string): string {
  const kept: string[] = [];
  // As node splits it: on spaces only, with backslash escapes only inside double quotes.
  const tokens = options.match(/(?:[^ "]|"(?:[^"\\]|\\.)*")+/g) ?? [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    // Node reads a flag name without its quotes and with _ for -.
    const flag = (name: string) => name.replace(/"/g, '').replace(/_/g, '-');
    if (PRELOAD_FLAGS.has(flag(token))) i++;
    else if (!PRELOAD_FLAGS.has(flag(token.split('=')[0]!))) kept.push(token);
  }
  return kept.join(' ');
}

function isIgnorablePathError(error: unknown): boolean {
  return (
    isRecord(error) && ['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes(String(error.code ?? ''))
  );
}

/**
 * Mtime of the `DEPLOYED-REVISION.json` marker for an immutable CLI snapshot
 * (`<snapshot>/packages/cli/bin/farmslot.mjs`), or null for a mutable checkout / missing path.
 */
async function deployedSnapshotMtimeMs(binPath: string): Promise<number | null> {
  try {
    await access(binPath, constants.X_OK);
    const resolved = await realpath(binPath);
    const workspaceRoot = path.resolve(path.dirname(resolved), '../../..');
    const marker = await stat(path.join(workspaceRoot, 'DEPLOYED-REVISION.json'));
    return marker.isFile() ? marker.mtimeMs : null;
  } catch (error) {
    if (isIgnorablePathError(error)) return null;
    throw error;
  }
}

/**
 * The instance's immutable CLI snapshot (`<home>/code/bin/farmslot`, which install.sh and
 * `farmslot update` link) wins over a mutable checkout in the user bin on layout-1 standalone
 * installs. On layout-1 fleet nodes deployed via `deploy-node.sh`, the deployed CLI snapshot in
 * `selected.code.bin` wins over any older leftover `<home>/code/bin/farmslot`. Layout 2 already
 * names the instance bin directly.
 */
export async function defaultTaskCli(selected: FarmPaths): Promise<string> {
  const userBin = path.join(selected.code.bin, 'farmslot');
  if (selected.layout === 2) return userBin;
  const instance = path.join(selected.home, 'code', 'bin', 'farmslot');
  try {
    await access(instance, constants.X_OK);
  } catch (error) {
    // No instance snapshot here (a fleet node): its user bin is the deployed snapshot.
    if (!isRecord(error) || !['ENOENT', 'ENOTDIR', 'EACCES'].includes(String(error.code)))
      throw error;
    return userBin;
  }
  const userSnapshotMtime = await deployedSnapshotMtimeMs(userBin);
  if (userSnapshotMtime !== null) {
    const instanceSnapshotMtime = await deployedSnapshotMtimeMs(instance);
    if (instanceSnapshotMtime === null || userSnapshotMtime > instanceSnapshotMtime) {
      return userBin;
    }
  }
  return instance;
}
