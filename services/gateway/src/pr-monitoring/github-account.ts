import { assertMonitoredPRIdentity, type PRSourceAccount } from '@farmslot/protocol';
import {
  extractGitHubOwnerFromRepo,
  resolveLocalGitHubAccountForOwner,
} from '@farmslot/protocol/node/github-account-routing';

import { type GhRequestOpts, github } from '../integrations/github-client.js';
import { defaultGitHubHost, resolveGitHubToken } from '../integrations/github-transport.js';
import { principalOwnerGeneration } from '../security/work-originator.js';

/** Resolve the named keyring account without changing gh's globally active account. */
export async function resolvePRSourceAccount(
  account: PRSourceAccount,
  ownerId: string,
): Promise<NonNullable<GhRequestOpts['account']>> {
  return (await resolveAccount(ownerId, account)).binding;
}

/** Resolve the node-local mapped account for `repo` (if any); propagates routing config errors. */
export function resolveMappedGitHubAccountForRepo(repo?: string): PRSourceAccount | undefined {
  const owner = extractGitHubOwnerFromRepo(repo);
  const login = owner ? resolveLocalGitHubAccountForOwner(owner) : undefined;
  return login ? { host: defaultGitHubHost(), login } : undefined;
}

/** Freeze the slot poster's existing default gh credential (or local owner mapping) without switching accounts. */
export function resolveDefaultPublicationAccount(ownerId: string, repo?: string) {
  return resolveAccount(ownerId, resolveMappedGitHubAccountForRepo(repo));
}

/**
 * Build a clean `gh` CLI child environment for a verified GitHub account binding.
 * Scrubs all inherited token variables first, sets `GH_HOST`, and sets `GITHUB_TOKEN`
 * for `github.com` and `*.ghe.com` tenancy hosts (matching ghinstance rules) or
 * `GH_ENTERPRISE_TOKEN` for custom GitHub Enterprise Server hosts so scripts like
 * `post-review.sh` (which unset `GH_TOKEN`) authenticate on every host kind.
 */
export function ghCliEnvForAccount(
  baseEnv: NodeJS.ProcessEnv,
  binding: Pick<NonNullable<GhRequestOpts['account']>, 'host' | 'token'>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  delete env.GH_ENTERPRISE_TOKEN;
  delete env.GITHUB_ENTERPRISE_TOKEN;
  env.GH_HOST = binding.host;
  const host = binding.host.toLowerCase();
  if (host === 'github.com' || host.endsWith('.ghe.com')) {
    env.GITHUB_TOKEN = binding.token;
  } else {
    env.GH_ENTERPRISE_TOKEN = binding.token;
  }
  return env;
}

/**
 * Resolve the review-gate publication account:
 * - Resolves the node-local owner mapping once and passes it directly into verification.
 * - When the repo has a local owner mapping (or invalid routing config), fail closed if `/user`
 *   verification or keyring resolution fails so formal review and inline comments never mix identities.
 * - When the repo is unmapped, preserve the optional-Viewed ambient fallback.
 */
export async function resolveReviewGatePublicationAccount(
  ownerId: string,
  repo?: string,
  resolveFn: (
    ownerId: string,
    account?: PRSourceAccount,
  ) => ReturnType<typeof resolveAccount> = resolveAccount,
): Promise<Awaited<ReturnType<typeof resolveAccount>> | undefined> {
  const mapped = resolveMappedGitHubAccountForRepo(repo);
  if (mapped) {
    return resolveFn(ownerId, mapped);
  }
  try {
    return await resolveFn(ownerId, undefined);
  } catch {
    // Viewed is optional when no local account mapping pins this repo; preserve the existing poster.
    return undefined;
  }
}

async function resolveAccount(ownerId: string, account?: PRSourceAccount) {
  if (account) {
    account = { ...account, host: account.host.toLowerCase(), login: account.login.toLowerCase() };
    assertMonitoredPRIdentity({ host: account.host, repo: 'validation/validation', number: 1 });
    if (!/^[a-z0-9][a-z0-9-]*$/i.test(account.login))
      throw new Error('Invalid GitHub account login');
  }
  const host = account?.host ?? 'github.com';
  const signal = account ? undefined : AbortSignal.timeout(5000);
  // Read from the keyring once per host/account; a 401 drops the cached token.
  const token = await resolveGitHubToken(host, account?.login);
  const binding = {
    host,
    token,
    scope: JSON.stringify([
      ownerId,
      principalOwnerGeneration(ownerId),
      account?.login ?? 'default-publication',
    ]),
  };
  const identity = await github.rest<unknown>('GET', 'user', {
    host,
    account: binding,
    force: account !== undefined,
    signal,
  });
  if (
    !identity ||
    typeof identity !== 'object' ||
    !('login' in identity) ||
    typeof identity.login !== 'string' ||
    !/^[a-z0-9][a-z0-9-]*$/i.test(identity.login) ||
    (account && identity.login.toLowerCase() !== account.login.toLowerCase())
  ) {
    throw new Error('GitHub credential does not match the selected account');
  }
  return { binding, account: { host, login: identity.login.toLowerCase() } };
}

/** Account references can be edited offline; a new binding must resolve to a real gateway credential. */
export async function verifyPRSourceAccountChange(
  account: PRSourceAccount,
  ownerId: string,
  previous?: PRSourceAccount,
): Promise<void> {
  if (
    previous &&
    previous.host.toLowerCase() === account.host.toLowerCase() &&
    previous.login.toLowerCase() === account.login.toLowerCase()
  )
    return;
  await resolvePRSourceAccount(account, ownerId);
}
