// How a task process's environment is chosen: its CLI and the NODE_OPTIONS it starts with.
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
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

/**
 * The instance's immutable CLI snapshot (`<home>/code/bin/farmslot`, which install.sh and
 * `farmslot update` link) wins over the layout's user bin: on a layout-1 standalone install that
 * bin is the operator's mutable checkout, which task pinning refuses. Layout 2 already names it.
 */
export async function defaultTaskCli(selected: FarmPaths): Promise<string> {
  const instance = path.join(selected.home, 'code', 'bin', 'farmslot');
  try {
    await access(instance, constants.X_OK);
    return instance;
  } catch (error) {
    // No instance snapshot here (a fleet node): its user bin is the deployed snapshot.
    if (!isRecord(error) || !['ENOENT', 'ENOTDIR', 'EACCES'].includes(String(error.code)))
      throw error;
    return path.join(selected.code.bin, 'farmslot');
  }
}
