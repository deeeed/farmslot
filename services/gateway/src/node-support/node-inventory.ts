import { isRecord } from '@farmslot/protocol/recipe';

import { shellExpressionForRemotePath } from '../core/remote-paths.js';
import { shellQuote } from '../core/tmux.js';

/**
 * What a node held before its activation. The gateway sends only the references that can match
 * it, and the node prunes only what is in it: anything else has unknown references.
 */
export interface NodeSupportInventory {
  /** Published bundle hashes, each with the identity of the directory that was listed. */
  bundles: Record<string, string>;
  /** Runs with a recorded reference journal. */
  runIds: string[];
}

/** Changes when a directory is renamed into place, so a bundle published again is not the listed one. */
export const NODE_SUPPORT_BUNDLE_IDENTITY_PYTHON = `def identity(bundle):return str(bundle.lstat().st_ctime_ns)
`;

/** Prints the inventory as one JSON line. A failure prints none and does not fail the command. */
export function nodeSupportInventoryCommand(supportRoot: string): string {
  const script = `import json,re,sys
from pathlib import Path
${NODE_SUPPORT_BUNDLE_IDENTITY_PYTHON}root=Path(sys.argv[1])
bundles={b.name:identity(b) for b in root.iterdir() if re.fullmatch('[a-f0-9]{64}',b.name) and b.is_dir() and not b.is_symlink()} if root.is_dir() else {}
runs=[json.loads(r.read_text())['runId'] for r in (root/'.active-run-references').glob('*.json')]
print(json.dumps({'bundles':bundles,'runIds':runs}))
`;
  return `{ python3 -c ${shellQuote(script)} ${shellExpressionForRemotePath(supportRoot)} || :; }`;
}

/** Undefined for anything but a complete inventory. */
export function parseNodeSupportInventory(
  line: string | undefined,
): NodeSupportInventory | undefined {
  if (!line) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    // A truncated or foreign line is an unknown inventory: the caller then prunes nothing.
    return undefined;
  }
  if (!isRecord(value) || !isRecord(value.bundles) || !Array.isArray(value.runIds))
    return undefined;
  const bundles: Record<string, string> = {};
  for (const [hash, identity] of Object.entries(value.bundles)) {
    if (typeof identity !== 'string') return undefined;
    bundles[hash] = identity;
  }
  const runIds: string[] = [];
  for (const runId of value.runIds) {
    if (typeof runId !== 'string') return undefined;
    runIds.push(runId);
  }
  return { bundles, runIds };
}
