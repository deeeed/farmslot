import path from 'node:path';

// Prettier 3 reads these from its working directory when no --ignore-path is given.
const DEFAULT_IGNORE_FILES = ['.gitignore', '.prettierignore'];
const IGNORES_DIST = /^\/?(\*\*\/)?dist(\/(\*\*)?)?$/m;

/**
 * Problems for every package script command that runs `prettier --check` against built dist/.
 * Prettier run from a workspace reads ignore files from that directory only, so a check is covered
 * when one of the ignore files it reads (the --ignore-path values, else the workspace defaults)
 * ignores dist/. The root .prettierignore does; a workspace's own ignore file may too.
 */
export function prettierCheckIgnoreProblems({ workspaceDir, scripts, readIgnore }) {
  const problems = [];
  for (const [name, script] of Object.entries(scripts ?? {})) {
    if (typeof script !== 'string') continue;
    for (const command of script.split(/&&|\|\||;/)) {
      if (!/\bprettier\b/.test(command) || !/(^|\s)(--check|-c)(\s|$)/.test(command)) continue;
      const explicit = [...command.matchAll(/--ignore-path(?:=|\s+)(\S+)/g)].map((m) => m[1]);
      const ignoreFiles = explicit.length > 0 ? explicit : DEFAULT_IGNORE_FILES;
      const covered = ignoreFiles.some((file) =>
        IGNORES_DIST.test(readIgnore(path.join(workspaceDir, file)) ?? ''),
      );
      if (!covered) {
        problems.push(
          `${workspaceDir}/package.json script "${name}" runs \`${command.trim()}\` without an ignore file that ignores dist/, so it checks built output. Use yarn format:check or --ignore-path ../../.prettierignore.`,
        );
      }
    }
  }
  return problems;
}
