import { isRecord } from '../recipe/common.js';

import type { SourceConfiguration, SourceEntryRef } from './contracts.js';

export function assertSourceEntry(value: unknown): asserts value is SourceEntryRef {
  if (
    !isRecord(value) ||
    typeof value.sourceId !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(String(value.sourceId)) ||
    typeof value.entry !== 'string' ||
    !isContainedSourceEntry(value.entry) ||
    Object.keys(value).some((key) => !['sourceId', 'entry'].includes(key))
  )
    throw new Error('Source binding requires a sourceId and contained relative entry');
}

export function isContainedSourceEntry(value: string): boolean {
  return (
    value === '.' ||
    (/^[a-zA-Z0-9_.@/-]+$/.test(value) &&
      !value.startsWith('/') &&
      !value.split('/').some((part) => !part || part === '.' || part === '..'))
  );
}

/** Credential-free Git repository identity; authentication remains Git's responsibility. */
export function canonicalSourceRepo(value: string): string {
  const scp = /^git@([^/:]+):([^\s]+)$/.exec(value);
  const url = new URL(scp ? `ssh://git@${scp[1]}/${scp[2]}` : value);
  if (
    !['https:', 'ssh:'].includes(url.protocol) ||
    url.password ||
    url.search ||
    url.hash ||
    (url.username && !(url.protocol === 'ssh:' && url.username === 'git')) ||
    !url.hostname ||
    !/^\/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+\/?$/.test(url.pathname)
  )
    throw new Error('Source repository must be a credential-free HTTPS or Git SSH identity');
  url.pathname = url.pathname.replace(/\/$/, '').replace(/\.git$/, '');
  return url.toString().replace(/\/$/, '');
}

export function assertSourceConfiguration(value: unknown): asserts value is SourceConfiguration {
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    !Number.isSafeInteger(value.revision) ||
    Number(value.revision) < 1 ||
    !Number.isSafeInteger(value.pollIntervalMs) ||
    Number(value.pollIntervalMs) < 1_000 ||
    Number(value.pollIntervalMs) > 300_000 ||
    !Array.isArray(value.sources) ||
    !isRecord(value.packs) ||
    Object.keys(value).some(
      (key) => !['schemaVersion', 'revision', 'pollIntervalMs', 'sources', 'packs'].includes(key),
    )
  )
    throw new Error('Invalid source configuration or unsupported schema');
  const ids = new Set<string>();
  for (const source of value.sources) {
    if (
      !isRecord(source) ||
      typeof source.id !== 'string' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(source.id) ||
      ids.has(source.id) ||
      !['pack', 'recipe-library', 'helper'].includes(String(source.kind)) ||
      typeof source.repo !== 'string' ||
      (source.ref !== undefined &&
        (typeof source.ref !== 'string' || !source.ref || source.ref.startsWith('-'))) ||
      Object.keys(source).some((key) => !['id', 'kind', 'repo', 'ref'].includes(key))
    )
      throw new Error('Invalid or duplicate source declaration');
    canonicalSourceRepo(source.repo);
    ids.add(source.id);
  }
  for (const [project, binding] of Object.entries(value.packs)) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(project)) throw new Error('Invalid pack name');
    assertSourceEntry(binding);
    if (!value.sources.some((source) => source.id === binding.sourceId && source.kind === 'pack'))
      throw new Error(`Pack ${project} references an undeclared pack source`);
  }
}

/** Canonical ordering is shared by locks, integrity receipts and mutation comparisons. */
export function canonicalSourceJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalSourceJson).join(',')}]`;
  if (isRecord(value))
    return `{${Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalSourceJson(value[key])}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

/** Full Git object IDs only: abbreviated or symbolic refs never identify an exact commit. */
export function isSourceCommitId(value: string): boolean {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
}

/** ADR-069 Amendment 2 ingress bound for one sealed local patch. */
export const SOURCE_PATCH_MAX_BYTES = 512 * 1024;

/**
 * A local patch is a bounded UTF-8 text unified diff. Binary hunks, NUL bytes and lone
 * surrogates (bytes that were not UTF-8) are refused because they cannot be reviewed as text.
 */
export function validateSourcePatchPayload(value: unknown): string[] {
  if (typeof value !== 'string' || !value) return ['A local patch requires unified diff text.'];
  const errors: string[] = [];
  if (new TextEncoder().encode(value).length > SOURCE_PATCH_MAX_BYTES)
    errors.push(`A local patch must be at most ${SOURCE_PATCH_MAX_BYTES / 1024} KiB.`);
  if (
    value.includes('\0') ||
    value.includes('\uFFFD') ||
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)
  )
    errors.push('A local patch must be UTF-8 text without NUL bytes.');
  if (/^GIT binary patch$|^Binary files .* differ$/m.test(value))
    errors.push('A local patch cannot contain binary changes.');
  if (!/^--- .*\n\+\+\+ .*\n@@ /m.test(value))
    errors.push('A local patch must be a unified diff with at least one hunk.');
  return errors;
}

/** Same digest in browsers, the CLI, the gateway and nodes (Web Crypto). */
export async function sourcePatchSha256(value: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Ingress check: a valid payload whose digest is the declared `patchSha256`. */
export async function validateSourcePatch(
  content: unknown,
  patchSha256: unknown,
): Promise<string[]> {
  const errors = validateSourcePatchPayload(content);
  if (typeof patchSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(patchSha256))
    errors.push('A local patch requires its lowercase hex SHA-256 digest.');
  else if (!errors.length && (await sourcePatchSha256(content as string)) !== patchSha256)
    errors.push('Local patch content does not match its SHA-256 digest.');
  return errors;
}
