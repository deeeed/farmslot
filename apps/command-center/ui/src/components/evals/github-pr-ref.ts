// A GitHub PR as `owner/repo#N`, a URL or a bare number.

export const QUALIFIED_PR = /^([^/\s#]+\/[^/\s#]+)#(\d+)$/;

export function githubPrUrl(repo: string, prNumber: number): string {
  return `https://github.com/${repo}/pull/${prNumber}`;
}

export function normalizeGithubPrRef(value: string | null | undefined): string {
  const trimmed = (value ?? '').trim();
  if (!trimmed) return '';
  const urlMatch = trimmed.match(
    /^https?:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/i,
  );
  if (urlMatch) return `${urlMatch[1]}#${urlMatch[2]}`;
  const shorthandMatch = trimmed.match(QUALIFIED_PR);
  if (shorthandMatch) return `${shorthandMatch[1]}#${shorthandMatch[2]}`;
  return trimmed;
}

export function githubPrUrlFromRef(ref: string | null | undefined): string {
  const normalized = normalizeGithubPrRef(ref);
  const match = normalized.match(QUALIFIED_PR);
  return match ? githubPrUrl(match[1], Number(match[2])) : '';
}

export function prNumberFromRef(ref: string | null | undefined): string {
  const normalized = normalizeGithubPrRef(ref);
  const match = normalized.match(/#(\d+)$/);
  return match?.[1] ?? '';
}
