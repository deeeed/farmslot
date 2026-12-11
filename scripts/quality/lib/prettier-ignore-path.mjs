import path from 'node:path';

/**
 * Why a workspace's format:check would check built output, or undefined when it would not.
 * Prettier run from a workspace reads ignore files from that directory only, so the root
 * .prettierignore (which ignores dist/) applies only when the script names it. A workspace that
 * keeps its own .prettierignore ignoring dist/ is covered too.
 */
export function formatCheckIgnoreProblem({ repoRoot, workspaceDir, script, ownIgnore }) {
  if (typeof script !== 'string' || !/\bprettier\b/.test(script)) return undefined;
  const ignorePaths = [...script.matchAll(/--ignore-path(?:=|\s+)(\S+)/g)].map((match) =>
    path.resolve(repoRoot, workspaceDir, match[1]),
  );
  if (ignorePaths.includes(path.join(repoRoot, '.prettierignore'))) return undefined;
  if (ignorePaths.length === 0 && ownIgnore !== undefined && /^(\*\*\/)?dist\/?$/m.test(ownIgnore))
    return undefined;
  return `${workspaceDir}/package.json format:check runs prettier without --ignore-path pointing at the root .prettierignore, so it checks built dist/ output.`;
}
