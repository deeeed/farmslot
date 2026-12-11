import {
  assertSourceEntry,
  isValidDomainName,
  parseRequiredSkillsConfig,
} from '@farmslot/protocol';

import type { RawProjectJson } from './project-types.js';
import {
  assertPlainObject,
  ENV_NAME_RE,
  isPlainObject,
  validateSafeRelativePath,
} from './validation-helpers.js';

const BLIND_ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

function validateEnvironmentMutation(value: unknown, field: string, projectConfig: string): void {
  const mutation = assertPlainObject(value, field, projectConfig);
  if (
    mutation.unset !== undefined &&
    (!Array.isArray(mutation.unset) ||
      mutation.unset.some((entry) => typeof entry !== 'string' || !ENV_NAME_RE.test(entry)))
  ) {
    throw new Error(`${projectConfig}: ${field}.unset must contain valid environment names`);
  }
  if (
    mutation.blind_environment !== undefined &&
    (!Array.isArray(mutation.blind_environment) ||
      mutation.blind_environment.some(
        (entry) => typeof entry !== 'string' || !BLIND_ENV_NAME_RE.test(entry),
      ))
  ) {
    throw new Error(
      `${projectConfig}: ${field}.blind_environment must contain upper-case environment names`,
    );
  }
  if (mutation.set === undefined) return;
  const setEntries = assertPlainObject(mutation.set, `${field}.set`, projectConfig);
  for (const [name, entry] of Object.entries(setEntries)) {
    if (!ENV_NAME_RE.test(name) || typeof entry !== 'string') {
      throw new Error(`${projectConfig}: ${field}.set must map valid environment names to strings`);
    }
  }
}

export function validateCommandEnvConfig(projectJson: RawProjectJson, projectConfig: string): void {
  const commandEnv = projectJson.command_env;
  if (!commandEnv) return;
  // Base command_env predates domain overlays and remains load-compatible.
  // Validate only the newly introduced domains boundary here.
  if (commandEnv.domains === undefined) return;
  if (!isPlainObject(commandEnv.domains)) {
    throw new Error(`${projectConfig}: command_env.domains must be an object`);
  }
  for (const [domain, mutation] of Object.entries(commandEnv.domains)) {
    if (!isValidDomainName(domain)) {
      throw new Error(`${projectConfig}: command_env.domains key "${domain}" is invalid`);
    }
    validateEnvironmentMutation(mutation, `command_env.domains.${domain}`, projectConfig);
  }
}

export function validateRequiredSkillsConfig(
  projectJson: RawProjectJson,
  projectConfig: string,
): void {
  if (projectJson.required_skills === undefined) return;
  try {
    parseRequiredSkillsConfig(projectJson.required_skills);
  } catch (error) {
    throw new Error(`${projectConfig}: ${(error as Error).message}`);
  }
}

function validateTemplateSourceRoot(rawRoot: unknown, field: string, projectConfig: string): void {
  const root = assertPlainObject(rawRoot, `${field}.root`, projectConfig);
  const rootKeys = Object.keys(root);
  if ('sourceId' in root) {
    assertSourceEntry(root);
  }
  if (
    !('sourceId' in root) &&
    (rootKeys.length !== 1 || (rootKeys[0] !== 'projectPath' && rootKeys[0] !== 'env'))
  ) {
    throw new Error(
      `${projectConfig}: ${field}.root must define exactly one of projectPath or env`,
    );
  }
  if ('projectPath' in root) {
    if (typeof root.projectPath !== 'string') {
      throw new Error(`${projectConfig}: ${field}.root.projectPath must be a string`);
    }
    validateSafeRelativePath(root.projectPath, `${field}.root.projectPath`, projectConfig);
  }
  if ('env' in root && (typeof root.env !== 'string' || !ENV_NAME_RE.test(root.env))) {
    throw new Error(`${projectConfig}: ${field}.root.env must be a valid environment name`);
  }
}

function validateTemplateSource(
  rawSource: unknown,
  field: string,
  sourceIds: Set<string>,
  projectConfig: string,
): void {
  const source = assertPlainObject(rawSource, field, projectConfig);
  if (typeof source.id !== 'string' || !source.id.trim()) {
    throw new Error(`${projectConfig}: ${field}.id must be a non-empty string`);
  }
  if (sourceIds.has(source.id)) {
    throw new Error(`${projectConfig}: duplicate execution-template source id "${source.id}"`);
  }
  sourceIds.add(source.id);
  if (
    typeof source.kind !== 'string' ||
    !['workspace', 'user', 'package', 'fallback'].includes(source.kind)
  ) {
    throw new Error(
      `${projectConfig}: ${field}.kind must be workspace, user, package, or fallback`,
    );
  }
  validateTemplateSourceRoot(source.root, field, projectConfig);
  if (source.subpath !== undefined) {
    if (typeof source.subpath !== 'string') {
      throw new Error(`${projectConfig}: ${field}.subpath must be a string`);
    }
    validateSafeRelativePath(source.subpath, `${field}.subpath`, projectConfig);
  }
  if (
    source.domains !== undefined &&
    (!Array.isArray(source.domains) ||
      source.domains.length === 0 ||
      source.domains.some((domain) => typeof domain !== 'string' || !isValidDomainName(domain)))
  ) {
    throw new Error(`${projectConfig}: ${field}.domains must contain valid domain names`);
  }
}

function validateTemplateDefaultRule(rawRule: unknown, field: string, projectConfig: string): void {
  const rule = assertPlainObject(rawRule, field, projectConfig);
  if (typeof rule.templateId !== 'string' || !rule.templateId.trim()) {
    throw new Error(`${projectConfig}: ${field}.templateId must be a non-empty string`);
  }
  const when = assertPlainObject(rule.when, `${field}.when`, projectConfig);
  const unknown = Object.keys(when).filter(
    (key) => !['flow', 'platform', 'runMode', 'domain'].includes(key),
  );
  if (unknown.length > 0) {
    throw new Error(`${projectConfig}: ${field}.when contains unknown field "${unknown[0]}"`);
  }
  for (const key of ['flow', 'platform'] as const) {
    const value = when[key];
    if (value !== undefined && (typeof value !== 'string' || !value.trim())) {
      throw new Error(`${projectConfig}: ${field}.when.${key} must be a non-empty string`);
    }
  }
  if (
    when.runMode !== undefined &&
    (typeof when.runMode !== 'string' ||
      !['autonomous', 'interactive', 'validation'].includes(when.runMode))
  ) {
    throw new Error(`${projectConfig}: ${field}.when.runMode is invalid`);
  }
  if (
    when.domain !== undefined &&
    (typeof when.domain !== 'string' || !isValidDomainName(when.domain))
  ) {
    throw new Error(`${projectConfig}: ${field}.when.domain is invalid`);
  }
}

export function validateExecutionTemplatesConfig(
  projectJson: RawProjectJson,
  projectConfig: string,
): void {
  const config = projectJson.execution_templates;
  if (!config) return;
  if (!isPlainObject(config)) {
    throw new Error(`${projectConfig}: execution_templates must be an object`);
  }
  if (config.sources !== undefined && !Array.isArray(config.sources)) {
    throw new Error(`${projectConfig}: execution_templates.sources must be an array`);
  }
  const sourceIds = new Set<string>();
  for (const [index, source] of (config.sources ?? []).entries()) {
    validateTemplateSource(
      source,
      `execution_templates.sources[${index}]`,
      sourceIds,
      projectConfig,
    );
  }
  if (config.defaults !== undefined && !Array.isArray(config.defaults)) {
    throw new Error(`${projectConfig}: execution_templates.defaults must be an array`);
  }
  for (const [index, rule] of (config.defaults ?? []).entries()) {
    validateTemplateDefaultRule(rule, `execution_templates.defaults[${index}]`, projectConfig);
  }
}
