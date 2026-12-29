import { createRequire } from 'node:module';

import {
  blindNoSkills,
  modelQuestionsOffByRunner,
  noSkillsArgsByRunner,
} from './model-questions.js';
import type { NativeAdapterOptions } from './types.js';

const { codexWorkspaceTrustConfig } = createRequire(import.meta.url)(
  '../../scripts/workspace-trust.cjs',
) as { codexWorkspaceTrustConfig(cwd: string, trust: 'trusted' | 'untrusted'): string };

const SECRET_ENV_NAME = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i;
// Codex's "core" set plus locale and terminal; none of them carries a secret.
const BASIC_SHELL_ENV = [
  'HOME',
  'LOGNAME',
  'PATH',
  'SHELL',
  'USER',
  'USERNAME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
];

/**
 * `shell_environment_policy` as an exact allowlist. Codex merges a `--config` table into
 * the node's, so `exclude` and `include_only` are spelled out to replace the node's
 * arrays, and `include_only` also drops any variable the node's own `set` adds.
 * `ZDOTDIR=/var/empty` stops zsh re-exporting secrets from the operator's
 * ~/.zshenv and ~/.zshrc.
 */
export function codexShellEnvironmentPolicy(names: readonly string[]): string {
  // Codex reads include_only entries as globs: only plain identifiers may pass.
  const refused = names.filter(
    (name) => SECRET_ENV_NAME.test(name) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name),
  );
  if (refused.length) {
    console.warn(
      `[native/codex] names kept out of Codex tool shells (secret-like or not a plain name): ${refused.join(', ')}`,
    );
  }
  const allowed = [
    ...new Set([...BASIC_SHELL_ENV, ...names.filter((name) => !refused.includes(name)), 'ZDOTDIR']),
  ];
  return `shell_environment_policy={inherit="all",exclude=[],include_only=[${allowed.map((name) => JSON.stringify(name)).join(',')}],set={ZDOTDIR="/var/empty"}}`;
}

export function buildCodexAppServerArgs(
  options: Pick<
    NativeAdapterOptions,
    'cwd' | 'filesystemPolicy' | 'shellEnvironmentNames' | 'modelQuestions' | 'env'
  >,
): string[] {
  return [
    // A read-only workspace cannot start repository MCP processes or operator hooks,
    // and its tool shells must keep explicit non-secret workflow env vars even when
    // the node configures shell_environment_policy.inherit = "core".
    ...(options.filesystemPolicy
      ? [
          '--config',
          codexWorkspaceTrustConfig(options.cwd, 'untrusted'),
          '--config',
          'features.hooks=false',
          '--config',
          codexShellEnvironmentPolicy(options.shellEnvironmentNames ?? []),
        ]
      : []),
    ...(options.modelQuestions === 'off' ? modelQuestionsOffByRunner.codex.args : []),
    ...(blindNoSkills(options.env) ? noSkillsArgsByRunner.codex : []),
    'app-server',
  ];
}
