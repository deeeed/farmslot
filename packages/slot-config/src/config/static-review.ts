import path from 'node:path';

import {
  isValidDomainName,
  parseReviewRuleDeclaration,
  type ProjectConfig,
  type RequiredSkillReview,
  type ReviewWorkspacePolicy,
  type ReviewWorkspaceSupportConfig,
} from '@farmslot/protocol';

import { referenceRepoKeysIn, referenceRepoPlaceholder } from '../hooks.js';

import type { RawProjectJson } from './project-types.js';
import { validateExecutionTemplatesConfig } from './validate-execution-templates.js';
import {
  assertObjectWithAllowedKeys,
  assertPlainObject,
  ENV_NAME_RE,
  validateSafeRelativePath,
} from './validation-helpers.js';

const STATIC_REVIEW_ALLOWED_KEYS = [
  'template_id',
  'instruction_files',
  'rule_pack',
  'domain',
  'support',
  'workspace',
] as const;

const DISALLOWED_SUPPORT_ENV_NAMES = new Set([
  'PATH',
  'NODE_OPTIONS',
  'NODE_PATH',
  'GIT_CEILING_DIRECTORIES',
]);

function parseStaticReviewRulePack(
  rawRulePack: unknown,
  projectConfig: string,
): RequiredSkillReview | undefined {
  if (rawRulePack === undefined) return undefined;
  try {
    return parseReviewRuleDeclaration(rawRulePack, 'static_review.rule_pack');
  } catch (error) {
    throw new Error(`${projectConfig}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function normalizeStaticReviewWorkspace(
  value: unknown,
  projectConfig: string,
): ReviewWorkspacePolicy | undefined {
  if (value === undefined) return undefined;
  const config = assertPlainObject(value, 'static_review.workspace', projectConfig);
  if (Object.keys(config).some((key) => !['retention_days', 'root'].includes(key))) {
    throw new Error(`${projectConfig}: static_review.workspace has an unsupported property`);
  }
  if (
    config.retention_days !== undefined &&
    (typeof config.retention_days !== 'number' ||
      !Number.isSafeInteger(config.retention_days) ||
      config.retention_days <= 0)
  ) {
    throw new Error(
      `${projectConfig}: static_review.workspace.retention_days must be a positive integer`,
    );
  }
  if (
    config.root !== undefined &&
    (typeof config.root !== 'string' || !path.isAbsolute(config.root) || config.root.includes('\0'))
  ) {
    throw new Error(`${projectConfig}: static_review.workspace.root must be an absolute path`);
  }
  return {
    ...(typeof config.retention_days === 'number' ? { retentionDays: config.retention_days } : {}),
    ...(typeof config.root === 'string' ? { root: config.root } : {}),
  };
}

function assertStaticReviewScalars(config: Record<string, unknown>, projectConfig: string): void {
  if (
    config.template_id !== undefined &&
    (typeof config.template_id !== 'string' || !/^\S+$/.test(config.template_id))
  ) {
    throw new Error(
      `${projectConfig}: static_review.template_id must be a non-empty catalog id without whitespace`,
    );
  }
  if (
    config.instruction_files !== undefined &&
    (!Array.isArray(config.instruction_files) ||
      config.instruction_files.some((file) => typeof file !== 'string' || !file.trim()))
  ) {
    throw new Error(
      `${projectConfig}: static_review.instruction_files must be an array of non-empty strings`,
    );
  }
  if (
    config.domain !== undefined &&
    (typeof config.domain !== 'string' || !isValidDomainName(config.domain))
  ) {
    throw new Error(`${projectConfig}: static_review.domain must be a valid domain`);
  }
}

/** Validate and project the static-review config without resolving the template catalog. */
export function normalizeRawStaticReview(
  raw: unknown,
  projectConfig: string,
  referenceRepos?: RawProjectJson['reference_repos'],
): ProjectConfig['staticReview'] {
  if (raw === undefined) return undefined;
  const config = assertPlainObject(raw, 'static_review', projectConfig);
  if (
    Object.keys(config).some(
      (key) => !(STATIC_REVIEW_ALLOWED_KEYS as readonly string[]).includes(key),
    )
  ) {
    throw new Error(
      `${projectConfig}: static_review only accepts template_id, instruction_files, rule_pack, domain, support and workspace`,
    );
  }
  const rulePack = parseStaticReviewRulePack(config.rule_pack, projectConfig);
  assertStaticReviewScalars(config, projectConfig);
  const workspace = normalizeStaticReviewWorkspace(config.workspace, projectConfig);
  if (config.support !== undefined) {
    validateStaticReviewSupport(config.support, projectConfig, referenceRepos);
  }
  return {
    ...(workspace ? { workspace } : {}),
    ...(config.domain !== undefined ? { domain: config.domain as string } : {}),
    ...(config.support !== undefined
      ? { support: structuredClone(config.support) as ReviewWorkspaceSupportConfig }
      : {}),
    ...(config.template_id !== undefined ? { templateId: config.template_id as string } : {}),
    ...(config.instruction_files !== undefined
      ? { instructionFiles: [...(config.instruction_files as string[])] }
      : {}),
    ...(rulePack ? { rulePack } : {}),
  };
}

/** Support environment values may bind only {{support}} and {{<key>_repo}} for declared reference repos. */
export function staticReviewSupportPlaceholdersAllowed(
  value: string,
  referenceRepos: RawProjectJson['reference_repos'],
): boolean {
  const keys = referenceRepoKeysIn(value);
  return (
    keys.every((key) => Object.hasOwn(referenceRepos ?? {}, key)) &&
    !keys
      .reduce(
        (rest, key) => rest.replaceAll(referenceRepoPlaceholder(key), ''),
        value.replaceAll('{{support}}', ''),
      )
      .includes('{{')
  );
}

type SupportSourceKind = 'skills' | 'libraries' | 'runtime';

function validateSupportSkillInstall(
  source: Record<string, unknown>,
  field: string,
  projectConfig: string,
): void {
  if (source.install === undefined) return;
  // ADR-058 Amendment 4: the skill repository's tools/install installs this skill for
  // `repo`, so the subpath names it as the installer does: domains/<domain>/skills/<skill>.
  const install = assertObjectWithAllowedKeys(
    source.install,
    ['repo'],
    `${field}.install`,
    projectConfig,
  );
  if (typeof install.repo !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/.test(install.repo)) {
    throw new Error(`${projectConfig}: ${field}.install.repo must be a repository name`);
  }
  if (
    typeof source.subpath !== 'string' ||
    !/^domains\/[a-z0-9][a-z0-9-]*\/skills\/[a-z0-9][a-z0-9-]*$/.test(source.subpath)
  ) {
    throw new Error(
      `${projectConfig}: ${field}.install needs subpath domains/<domain>/skills/<skill>`,
    );
  }
}

function validateSupportSourceEntry(
  item: unknown,
  kind: SupportSourceKind,
  names: Set<string>,
  projectConfig: string,
): void {
  const field = `static_review.support.${kind}`;
  const allowed = [
    'name',
    'root',
    'subpath',
    ...(kind === 'libraries' ? [] : ['entry']),
    ...(kind === 'skills' ? ['install'] : []),
  ];
  const source = assertObjectWithAllowedKeys(item, allowed, field, projectConfig);
  if (
    typeof source.name !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(source.name) ||
    names.has(source.name)
  ) {
    throw new Error(`${projectConfig}: ${field} requires unique safe names`);
  }
  names.add(source.name);
  validateExecutionTemplatesConfig(
    {
      execution_templates: {
        sources: [
          {
            id: source.name,
            kind: 'workspace',
            root: source.root,
            ...(source.subpath !== undefined ? { subpath: source.subpath } : {}),
          },
        ],
      },
    } as RawProjectJson,
    projectConfig,
  );
  if (kind === 'libraries') return;
  if (typeof source.entry !== 'string') {
    throw new Error(`${projectConfig}: ${field}.entry must be a relative file`);
  }
  validateSafeRelativePath(source.entry, `${field}.entry`, projectConfig);
  if (
    source.entry.split(/[\\/]/).some((part) => !part || part === '.') ||
    /[\0\r\n]/.test(source.entry)
  ) {
    throw new Error(`${projectConfig}: ${field}.entry must be a confined relative file`);
  }
  if (kind === 'skills') {
    if (/[\\/]/.test(source.entry)) {
      throw new Error(`${projectConfig}: skill entry must be at its source root`);
    }
    validateSupportSkillInstall(source, field, projectConfig);
  }
  if (kind === 'runtime' && !/\.(js|mjs|cjs)$/.test(source.entry)) {
    throw new Error(`${projectConfig}: runtime entry must be compiled Node code`);
  }
}

function validateSupportEnvironment(
  rawEnv: unknown,
  projectConfig: string,
  referenceRepos?: RawProjectJson['reference_repos'],
): void {
  if (rawEnv === undefined) return;
  const env = assertPlainObject(rawEnv, 'support environment', projectConfig);
  for (const [name, value] of Object.entries(env)) {
    if (
      !ENV_NAME_RE.test(name) ||
      DISALLOWED_SUPPORT_ENV_NAMES.has(name) ||
      typeof value !== 'string' ||
      value.includes('\0') ||
      !staticReviewSupportPlaceholdersAllowed(value, referenceRepos)
    ) {
      throw new Error(`${projectConfig}: unsupported support environment binding ${name}`);
    }
  }
}

export function validateStaticReviewSupport(
  raw: unknown,
  projectConfig: string,
  referenceRepos?: RawProjectJson['reference_repos'],
): asserts raw is ReviewWorkspaceSupportConfig {
  const config = assertObjectWithAllowedKeys(
    raw,
    ['skills', 'libraries', 'runtime', 'environment'],
    'static_review.support',
    projectConfig,
  );
  for (const kind of ['skills', 'libraries', 'runtime'] as const) {
    const rawValue = config[kind];
    if (rawValue === undefined) continue;
    let sources: readonly unknown[];
    if (kind === 'runtime') {
      sources = [rawValue];
    } else if (Array.isArray(rawValue)) {
      sources = rawValue;
    } else {
      throw new Error(`${projectConfig}: static_review.support.${kind} must be an array`);
    }
    const names = new Set<string>();
    for (const item of sources) {
      validateSupportSourceEntry(item, kind, names, projectConfig);
    }
  }
  validateSupportEnvironment(config.environment, projectConfig, referenceRepos);
}
