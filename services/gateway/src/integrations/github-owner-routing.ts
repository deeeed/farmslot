// Which keyring login a GitHub call to an owner uses: `null` is the ambient account, and
// `undefined` leaves the choice to an explicit account binding.
import {
  assertLocalGitHubAccountForWrite,
  extractGitHubOwnerFromRepo,
  resolveLocalGitHubAccountForOwner,
} from '@farmslot/protocol/node/github-account-routing';

import type { GhRequestOpts } from './github-client.js';

export function resolveLocalOwnerRouting(
  owner: string | undefined,
  account?: GhRequestOpts['account'],
): string | null | undefined {
  if (account) return undefined;
  return owner ? (resolveLocalGitHubAccountForOwner(owner) ?? null) : null;
}

/** Routing for a PR write: an unmapped owner refuses instead of using the ambient account. */
export function resolvePrWriteRouting(
  repo: string,
  account?: GhRequestOpts['account'],
): string | null | undefined {
  if (!account) assertLocalGitHubAccountForWrite(repo);
  return resolveLocalOwnerRouting(extractGitHubOwnerFromRepo(repo), account);
}
