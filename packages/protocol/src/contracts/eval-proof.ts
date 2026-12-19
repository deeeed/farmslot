export interface EvalProofSource {
  baseSha: string;
  headSha: string;
  treeSha: string;
  diffSha256: string;
  recordedDiffSha256?: string;
  baseTreeSha?: string;
  scrubbedBaseSha?: string;
  scrubbedHeadSha?: string;
}

const FULL_GIT_HASH_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const SHA256_RE = /^[a-f0-9]{64}$/;

const isFullGitHash = (value: unknown): value is string =>
  typeof value === 'string' && FULL_GIT_HASH_RE.test(value);

export function isEvalProofSource(value: unknown): value is EvalProofSource {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const source = value as Record<string, unknown>;
  if (!['baseSha', 'headSha', 'treeSha'].every((key) => isFullGitHash(source[key]))) return false;
  const hashLength = (source.treeSha as string).length;
  const scrubbed = [source.baseTreeSha, source.scrubbedBaseSha, source.scrubbedHeadSha];
  if (
    scrubbed.some((item) => item !== undefined) &&
    !scrubbed.every((item) => isFullGitHash(item) && item.length === hashLength)
  )
    return false;
  if (typeof source.diffSha256 !== 'string' || !SHA256_RE.test(source.diffSha256)) return false;
  if (
    source.recordedDiffSha256 !== undefined &&
    (typeof source.recordedDiffSha256 !== 'string' || !SHA256_RE.test(source.recordedDiffSha256))
  )
    return false;
  return true;
}
