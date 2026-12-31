// onboarding/pack-source.ts: which pack sources are accepted, and how they are printed.
import { canonicalSourceRepo, isPackRef } from '@farmslot/protocol';
import { isGitPackSource } from '@farmslot/protocol/node/farmslot-home';
import { sourceBoundProjects } from '@farmslot/slot-config';

import { PackOperationError } from './pack-error.js';

/** Credential-free identity of a Git pack source. The refusal never repeats the URL. */
export function packSourceUrl(source: string): string {
  try {
    return canonicalSourceRepo(source);
  } catch {
    // canonicalSourceRepo rejects for one reason; `new URL` would quote the URL, token included.
    throw new PackOperationError(
      'SOURCE_REFUSED',
      'pack source must be an https:// or git@ (SSH) repository URL without a username, password or token; keep credentials in your Git credential helper or SSH agent',
    );
  }
}

/**
 * `source` without any password, token or query, safe to print or store. An SSH user name stays: it
 * selects the account and is not a secret.
 */
export function withoutUrlCredentials(source: string): string {
  const url = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*@)?([^?#]*)/i.exec(source);
  if (!url || url[1].toLowerCase() === 'file') return source;
  const user = /^ssh$/i.test(url[1]) ? (url[2] ?? '').replace(/:.*(?=@$)/, '') : '';
  return `${url[1]}://${user}${url[3]}`;
}

/** Any text that may quote a URL, such as Git's own messages. A password may hold a quote itself. */
export const withoutCredentialsIn = (text: string): string =>
  text.replace(/[a-z][a-z0-9+.-]*:\/\/(?:[^\s/?#]*@)?[^\s'"]*/gi, withoutUrlCredentials);

/**
 * The source an older install recorded, without the credentials it may carry. Other forms the
 * rule refuses stay refused.
 */
export function recordedPackSource(source: string): string {
  if (!isGitPackSource(source)) return source;
  const clean = withoutUrlCredentials(source);
  packSourceUrl(clean);
  return clean;
}

/** A branch, tag or commit name safe to hand to Git. */
export function assertPackRef(ref: string): string {
  if (!isPackRef(ref))
    throw new PackOperationError(
      'REF_MISSING',
      `not a branch, tag or commit: ${JSON.stringify(ref)}`,
    );
  return ref;
}

export const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export function assertNotSourceBound(projects: readonly string[]): void {
  const bound = sourceBoundProjects();
  const found = projects.filter((name) => bound.has(name));
  if (found.length > 0)
    throw new PackOperationError(
      'SOURCE_BOUND',
      `${found.join(', ')} follow(s) a declared source; update with: farmslot sources sync`,
    );
}
