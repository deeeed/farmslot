// Which keyring login a GitHub call to an owner uses: `null` is the ambient account, and
// `undefined` leaves the choice to an explicit account binding.
import {
  extractGitHubOwnerFromRestPath,
  resolveLocalGitHubAccountForOwner,
  resolveLocalGitHubAccountForWrite,
} from '@farmslot/protocol/node/github-account-routing';

import type { GhRequestOpts } from './github-client.js';

export function resolveLocalOwnerRouting(
  owner: string | undefined,
  account?: GhRequestOpts['account'],
): string | null | undefined {
  if (account) return undefined;
  return owner ? (resolveLocalGitHubAccountForOwner(owner) ?? null) : null;
}

/** Routing for a repository write: an unmapped owner refuses instead of using the ambient account. */
export function resolveWriteRouting(
  repo: string,
  account?: GhRequestOpts['account'],
): string | null | undefined {
  if (account) return undefined;
  return resolveLocalGitHubAccountForWrite(repo) ?? null;
}

/** Routing for a REST call: writes under `repos/<owner>/<name>` need a mapped owner, reads do not. */
export function resolveRestRouting(
  isWrite: boolean,
  path: string,
  account?: GhRequestOpts['account'],
): string | null | undefined {
  const repo = isWrite ? /(?:^|\/)repos\/([^/?#]+\/[^/?#]+)/.exec(path)?.[1] : undefined;
  return repo
    ? resolveWriteRouting(repo, account)
    : resolveLocalOwnerRouting(extractGitHubOwnerFromRestPath(path), account);
}
