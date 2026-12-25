import { isRecord } from '@farmslot/protocol/recipe';

import { shellExpressionForRemotePath } from '../core/remote-paths.js';
import { shellQuote } from '../core/tmux.js';

/** What a node holds that retention references can match. */
export interface NodeSupportInventory {
  /** Published bundle hashes. */
  bundles: string[];
  /** Runs with a recorded reference journal. */
  runIds: string[];
}

/** The node holds something its inventory did not list, and has changed nothing. */
export const NODE_SUPPORT_INVENTORY_STALE_EXIT = 76;

/** Shared by the listing and the check under the activation lock, so both see the same set. */
export const NODE_SUPPORT_INVENTORY_PYTHON = `def support_inventory(root):
 if not root.is_dir():return [],[]
 bundles=[b.name for b in root.iterdir() if re.fullmatch('[a-f0-9]{64}',b.name) and b.is_dir() and not b.is_symlink()]
 return bundles,[json.loads(r.read_text())['runId'] for r in (root/'.active-run-references').glob('*.json')]
`;

/**
 * Prints the inventory as one JSON line, without the activation lock: the activation checks it
 * again under that lock. A failure prints no line, and the caller then sends every reference.
 */
export function nodeSupportInventoryCommand(supportRoot: string): string {
  const script = `import json,re,sys
from pathlib import Path
${NODE_SUPPORT_INVENTORY_PYTHON}bundles,runs=support_inventory(Path(sys.argv[1]))
print(json.dumps({'bundles':bundles,'runIds':runs}))
`;
  return `{ python3 -c ${shellQuote(script)} ${shellExpressionForRemotePath(supportRoot)} || :; }`;
}

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

/** Undefined for anything but a complete inventory: unknown contents need every reference. */
export function parseNodeSupportInventory(
  line: string | undefined,
): NodeSupportInventory | undefined {
  if (!line) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    // A truncated or foreign line is an unknown inventory, which the caller handles.
    return undefined;
  }
  if (!isRecord(value) || !isStringArray(value.bundles) || !isStringArray(value.runIds))
    return undefined;
  return { bundles: value.bundles, runIds: value.runIds };
}
