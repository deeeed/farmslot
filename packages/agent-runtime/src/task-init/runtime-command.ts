import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const TASK_PATH_VAR_KEYS = [
  'TASK_DIR',
  'REPO',
  'farmslot_dir',
  'FARMSLOT_DIR',
  'node_support_dir',
  'NODE_SUPPORT_DIR',
  'BRANCH_UPDATE_SCRIPT',
] as const;

const TASK_COMMAND_VAR_KEYS = [
  'AC_CMD',
  'ARTIFACT_CHECK_CMD',
  'RECIPE_QUALITY_FEEDBACK_CMD',
] as const;

/** Expand a leading `~` or `~/` to an absolute path so double-quoted shell arguments work in zsh/bash. */
export function expandCommandHomePath(
  word: string,
  home: string = process.env.HOME || os.homedir(),
): string {
  if (word === '~') return home;
  if (word.startsWith('~/')) return path.join(home, word.slice(2));
  return word;
}

/** Expand double-quoted `"~/..."` paths inside a pre-rendered shell command string. */
export function expandQuotedHomeInCommand(
  command: string,
  home: string = process.env.HOME || os.homedir(),
): string {
  const escaped = home.replace(/(["\\`])/g, '\\$1');
  return command.replace(/"~(?=\/|")/g, () => `"${escaped}`);
}

/** Expand tilde-prefixed task path variables and double-quoted tilde commands for TASK.md generation. */
export function expandTaskDocumentVars(
  vars: Record<string, string>,
  home: string = process.env.HOME || os.homedir(),
): Record<string, string> {
  const next = { ...vars };
  for (const key of TASK_PATH_VAR_KEYS) {
    if (typeof next[key] === 'string') next[key] = expandCommandHomePath(next[key], home);
  }
  for (const key of TASK_COMMAND_VAR_KEYS) {
    if (typeof next[key] === 'string') next[key] = expandQuotedHomeInCommand(next[key], home);
  }
  return next;
}

/** Double quotes preserve spaces and `$VAR` expansion; leading `~/` expands first because zsh/bash never expand `~` inside quotes. */
export function quoteMarkCommandWord(word: string): string {
  const expanded = expandCommandHomePath(word);
  return `"${expanded.replace(/(["\\`])/g, '\\$1')}"`;
}

/** Use the SDK installation that writes the task. */
export function installedRuntimeScriptCommand(filename: string): string {
  return `node ${quoteMarkCommandWord(path.join(packageRoot, 'scripts', filename))}`;
}

/** Retained paths are literal shell arguments. */
export function quoteTaskPath(word: string): string {
  return `'${word.replace(/'/g, `'"'"'`)}'`;
}

/** The fixed marker command of a task that retains its CLI. */
export function retainedMarkCommand(executable: string): string {
  return `${quoteTaskPath(executable)} task mark`;
}

export function installedTaskCommands(mapPath?: (file: string) => string): {
  AC_CMD: string;
  ARTIFACT_CHECK_CMD: string;
  RECIPE_QUALITY_FEEDBACK_CMD: string;
  BRANCH_UPDATE_SCRIPT: string;
} {
  const file = path.join(packageRoot, 'bin/farmslot-agent.mjs');
  const entry = `node ${quoteMarkCommandWord(mapPath ? mapPath(file) : file)}`;
  const branchScript = path.join(packageRoot, 'scripts/branch-update.mjs');
  return {
    AC_CMD: `${entry} ac`,
    RECIPE_QUALITY_FEEDBACK_CMD: `${entry} recipe-quality feedback`,
    ARTIFACT_CHECK_CMD: `${entry} artifact-check`,
    BRANCH_UPDATE_SCRIPT: expandCommandHomePath(mapPath ? mapPath(branchScript) : branchScript),
  };
}
