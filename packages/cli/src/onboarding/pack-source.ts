// onboarding/pack-source.ts: which pack sources are accepted, and how they are printed.
import { canonicalSourceRepo } from '@farmslot/protocol';
import { isGitPackSource } from '@farmslot/protocol/node/farmslot-home';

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

/** `source` with any URL username and password removed, safe to print or store. */
export function withoutUrlCredentials(source: string): string {
  return source.replace(/^(https?:\/\/|git:\/\/)[^/@]*@/i, '$1');
}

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
  if (!ref || ref.startsWith('-') || /[\s\x00-\x1f\x7f:?*[\\^~]|\.\./.test(ref))
    throw new PackOperationError(
      'REF_MISSING',
      `not a branch, tag or commit: ${JSON.stringify(ref)}`,
    );
  return ref;
}

export const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
