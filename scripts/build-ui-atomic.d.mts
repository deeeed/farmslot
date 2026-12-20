export function uiBuildState(repoRoot: string): 'current' | 'stale' | 'missing';
export function uiInputHash(repoRoot: string): string;
export function buildUiAtomic(
  repoRoot: string,
  options?: { force?: boolean; log?: (line: string) => void },
): Promise<boolean>;
