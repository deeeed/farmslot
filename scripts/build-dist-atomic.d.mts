export interface WorkspacePackage {
  dir: string;
  pkg: { name: string; scripts?: Record<string, string>; [key: string]: unknown };
}

export function workspacePackages(repoRoot: string): Map<string, WorkspacePackage>;
export function staleDists(repoRoot: string, names: string[]): string[];
export function buildDistAtomic(
  repoRoot: string,
  names: string[],
  log?: (line: string) => void,
  options?: { force?: boolean },
): Promise<{ built: string[]; skipped: string[] }>;
export function inputHash(
  repoRoot: string,
  name: string,
  byName: Map<string, WorkspacePackage>,
): string;
export const BUILD_HASH_FILE: string;
