import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { BuildAncestry } from '@farmslot/protocol';

import { execFileArgv } from '../core/exec.js';

/** The gateway's own checkout: node build SHAs are ordered against its history. */
const checkout = dirname(fileURLToPath(import.meta.url));

/** `git merge-base --is-ancestor`: true, false, or undefined when git cannot tell (unknown SHA). */
async function isAncestor(
  repo: string,
  older: string,
  newer: string,
): Promise<boolean | undefined> {
  const { exitCode } = await execFileArgv(
    ['git', '-C', repo, 'merge-base', '--is-ancestor', older, newer],
    { timeout: 10_000 },
  );
  return exitCode === 0 ? true : exitCode === 1 ? false : undefined;
}

/** How `nodeSha` relates to `gatewaySha` in `repo` (the gateway's own checkout by default). */
export async function resolveBuildAncestry(
  nodeSha: string,
  gatewaySha: string,
  repo = checkout,
): Promise<BuildAncestry> {
  const [nodeOlder, gatewayOlder] = await Promise.all([
    isAncestor(repo, nodeSha, gatewaySha),
    isAncestor(repo, gatewaySha, nodeSha),
  ]);
  if (nodeOlder === undefined || gatewayOlder === undefined) return 'unknown';
  if (nodeOlder) return 'ancestor';
  return gatewayOlder ? 'descendant' : 'diverged';
}
