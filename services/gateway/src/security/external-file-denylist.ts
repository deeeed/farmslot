import {
  checkSensitiveFileDenylist,
  checkSensitiveFilePathAndRealpath,
  normalizeSensitivePath,
  type SensitiveFileDenylistOptions,
  type SensitiveFileDenylistResult,
} from '@farmslot/agent-runtime/native/sensitive-file-denylist';

export type ExternalFileDenylistOptions = Pick<SensitiveFileDenylistOptions, 'homeDir'>;
export type ExternalFileDenylistResult = SensitiveFileDenylistResult;

/** Normalize an absolute or `~`-prefixed POSIX path; returns null if invalid or unexpandable. */
export function normalizeExternalPath(rawPath: string, homeDir?: string): string | null {
  return normalizeSensitivePath(rawPath, homeDir);
}

/**
 * Checks a single path against the external-file sensitive-path denylist.
 * Callers MUST run this on both the lexical path and the realpath-resolved canonical path.
 */
export function checkExternalFileDenylist(
  candidatePath: string,
  options: ExternalFileDenylistOptions = {},
): ExternalFileDenylistResult {
  return checkSensitiveFileDenylist(candidatePath, options);
}

/** Checks both the lexical path and the realpath-resolved canonical path against the denylist. */
export function checkExternalFilePathAndRealpath(
  lexicalPath: string,
  canonicalPath: string,
  options: ExternalFileDenylistOptions = {},
): ExternalFileDenylistResult {
  return checkSensitiveFilePathAndRealpath(lexicalPath, canonicalPath, options);
}
