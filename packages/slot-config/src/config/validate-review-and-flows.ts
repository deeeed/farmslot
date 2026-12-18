import {
  evalHarnessSourceEntry,
  FAILURE_CATEGORIES,
  isContainedSourceEntry,
  isReviewMode,
  isScriptedCommandRuntime,
} from '@farmslot/protocol';

import type { RawProjectJson } from './project-types.js';
import { assertPlainObject, isPlainObject } from './validation-helpers.js';

const REVIEW_ALLOWED_KEYS = [
  'enabled',
  'runner',
  'model',
  'effort',
  'max_retries',
  'review_timeout_min',
  'review_inactivity_timeout_min',
  'execution_templates',
  'mode',
];

export function validateReviewConfig(projectJson: RawProjectJson, projectConfig: string): void {
  if ('self_review' in projectJson) {
    throw new Error(
      `${projectConfig}: self_review was removed; convert it to review with a warm/cold mode`,
    );
  }
  const review = projectJson.review;
  if (!review) return;
  if (!isPlainObject(review)) {
    throw new Error(`${projectConfig}: review must be an object`);
  }
  const unknown = Object.keys(review).find((key) => !REVIEW_ALLOWED_KEYS.includes(key));
  if (unknown) {
    const hint =
      unknown === 'session_policy' ? '; convert session policy to review.mode warm or cold' : '';
    throw new Error(`${projectConfig}: review contains unsupported property: ${unknown}${hint}`);
  }
  if (review.mode !== undefined && !isReviewMode(review.mode)) {
    throw new Error(`${projectConfig}: review.mode must be warm or cold`);
  }
  if (
    review.review_inactivity_timeout_min !== undefined &&
    (!Number.isFinite(review.review_inactivity_timeout_min) ||
      review.review_inactivity_timeout_min <= 0)
  ) {
    throw new Error(`${projectConfig}: review.review_inactivity_timeout_min must be positive`);
  }
}

function validatePublicationReviewFlow(
  flow: 'fix-bug' | 'dev',
  flowConfig: { minimum_reviews?: number },
  projectConfig: string,
): void {
  if (!isPlainObject(flowConfig)) {
    throw new Error(`${projectConfig}: publication_review.${flow} must be an object`);
  }
  const unknown = Object.keys(flowConfig).find((key) => key !== 'minimum_reviews');
  if (unknown) {
    const hint =
      unknown === 'minimum_independent_reviews'
        ? '; convert it to minimum_reviews'
        : unknown === 'require_cross_runner'
          ? '; remove runner-diversity policy'
          : '';
    throw new Error(
      `${projectConfig}: publication_review.${flow} contains unsupported property: ${unknown}${hint}`,
    );
  }
  const minReviews = flowConfig.minimum_reviews;
  if (minReviews !== undefined && (!Number.isInteger(minReviews) || minReviews < 0)) {
    throw new Error(
      `${projectConfig}: publication_review.${flow}.minimum_reviews must be a non-negative integer`,
    );
  }
}

export function validatePublicationReviewConfig(
  projectJson: RawProjectJson,
  projectConfig: string,
): void {
  const cfg = projectJson.publication_review;
  if (!cfg) return;
  if (!isPlainObject(cfg)) {
    throw new Error(`${projectConfig}: publication_review must be an object`);
  }
  const unknownFlow = Object.keys(cfg).find((key) => key !== 'fix-bug' && key !== 'dev');
  if (unknownFlow) {
    throw new Error(
      `${projectConfig}: publication_review contains unsupported flow: ${unknownFlow}`,
    );
  }
  for (const flow of ['fix-bug', 'dev'] as const) {
    const flowConfig = cfg[flow];
    if (flowConfig) validatePublicationReviewFlow(flow, flowConfig, projectConfig);
  }
}

export function validateEvalHarnessesConfig(
  projectJson: RawProjectJson,
  projectConfig: string,
): void {
  const cfg = projectJson.eval_harnesses;
  if (!cfg) return;
  if (!isPlainObject(cfg)) {
    throw new Error(`${projectConfig}: eval_harnesses must be an object`);
  }
  for (const [name, entry] of Object.entries(cfg)) {
    if (!/^[a-z][a-z0-9-]*$/.test(name)) {
      throw new Error(`${projectConfig}: eval_harnesses key "${name}" is invalid`);
    }
    if (!isPlainObject(entry)) {
      throw new Error(`${projectConfig}: eval_harnesses.${name} must be an object`);
    }
    for (const field of ['repo_url', 'path', 'local_path', 'default_ref', 'source'] as const) {
      if (entry[field] !== undefined && typeof entry[field] !== 'string') {
        throw new Error(`${projectConfig}: eval_harnesses.${name}.${field} must be a string`);
      }
    }
    const declared = evalHarnessSourceEntry(entry);
    if (declared && !isContainedSourceEntry(declared.entry))
      throw new Error(`${projectConfig}: eval_harnesses.${name}.path escapes its source`);
    if (!declared && !entry.repo_url && !entry.local_path) {
      throw new Error(
        `${projectConfig}: eval_harnesses.${name} must define repo_url, local_path or a declared source`,
      );
    }
    if (entry.repo_url && !entry.path) {
      throw new Error(`${projectConfig}: eval_harnesses.${name}.path is required with repo_url`);
    }
  }
}

function validateAutoRecoveryStringArray(
  value: unknown,
  field: string,
  projectConfig: string,
): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new Error(`${projectConfig}: auto_recovery.${field} must be a string[]`);
  }
}

function validateAutoRecoveryLlm(
  llm: NonNullable<RawProjectJson['auto_recovery']>['llm'],
  projectConfig: string,
): void {
  if (!llm) return;
  if (llm.enabled !== undefined && typeof llm.enabled !== 'boolean') {
    throw new Error(`${projectConfig}: auto_recovery.llm.enabled must be a boolean`);
  }
  if (
    llm.dailyUsdCap !== undefined &&
    (typeof llm.dailyUsdCap !== 'number' ||
      !Number.isFinite(llm.dailyUsdCap) ||
      llm.dailyUsdCap < 0)
  ) {
    throw new Error(
      `${projectConfig}: auto_recovery.llm.dailyUsdCap must be a finite non-negative number`,
    );
  }
  if (llm.timeoutMs !== undefined && (!Number.isInteger(llm.timeoutMs) || llm.timeoutMs < 0)) {
    throw new Error(`${projectConfig}: auto_recovery.llm.timeoutMs must be a non-negative integer`);
  }
}

export function validateAutoRecoveryConfig(
  projectJson: RawProjectJson,
  projectConfig: string,
): void {
  const cfg = projectJson.auto_recovery;
  if (!cfg) return;
  if (cfg.enabled !== undefined && typeof cfg.enabled !== 'boolean') {
    throw new Error(`${projectConfig}: auto_recovery.enabled must be a boolean`);
  }
  if (
    cfg.maxAttempts !== undefined &&
    (!Number.isInteger(cfg.maxAttempts) || cfg.maxAttempts < 0)
  ) {
    throw new Error(`${projectConfig}: auto_recovery.maxAttempts must be a non-negative integer`);
  }
  validateAutoRecoveryStringArray(cfg.allowedSteps, 'allowedSteps', projectConfig);
  validateAutoRecoveryStringArray(cfg.allowedCategories, 'allowedCategories', projectConfig);
  if (
    cfg.allowedCategories?.some(
      (category) => !(FAILURE_CATEGORIES as readonly string[]).includes(category),
    )
  ) {
    throw new Error(
      `${projectConfig}: auto_recovery.allowedCategories contains an unknown failure category`,
    );
  }
  validateAutoRecoveryStringArray(cfg.disabled_patterns, 'disabled_patterns', projectConfig);
  validateAutoRecoveryLlm(cfg.llm, projectConfig);
}

export function validateBacklogConfig(projectJson: RawProjectJson, projectConfig: string): void {
  const cfg = projectJson.backlog;
  if (!cfg) return;
  if (!isPlainObject(cfg)) {
    throw new Error(`${projectConfig}: backlog must be an object`);
  }
  if (cfg.auto_dispatch !== undefined) {
    if (!isPlainObject(cfg.auto_dispatch)) {
      throw new Error(`${projectConfig}: backlog.auto_dispatch must be an object`);
    }
    if (typeof cfg.auto_dispatch.enabled !== 'boolean') {
      throw new Error(`${projectConfig}: backlog.auto_dispatch.enabled must be a boolean`);
    }
  }
}

export function validateRoadmapConfig(projectJson: RawProjectJson, projectConfig: string): void {
  const cfg = projectJson.roadmap;
  if (!cfg) return;
  if (!isPlainObject(cfg)) {
    throw new Error(`${projectConfig}: roadmap must be an object`);
  }
  for (const field of [
    'refinement_prompt',
    'refinement_prompt_path',
    'runner_command',
    'farmslot_command',
  ] as const) {
    if (cfg[field] !== undefined && typeof cfg[field] !== 'string') {
      throw new Error(`${projectConfig}: roadmap.${field} must be a string`);
    }
  }
}

function validateScriptedCommand(
  name: string,
  rawCommandConfig: unknown,
  projectConfig: string,
): void {
  if (!/^[a-z][a-z0-9-]*$/.test(name)) {
    throw new Error(`${projectConfig}: scripted.commands key "${name}" is invalid`);
  }
  const commandConfig = assertPlainObject(
    rawCommandConfig,
    `scripted.commands.${name}`,
    projectConfig,
  );
  if (typeof commandConfig.command !== 'string' || !commandConfig.command.trim()) {
    throw new Error(
      `${projectConfig}: scripted.commands.${name}.command must be a non-empty string`,
    );
  }
  const timeoutMs = commandConfig.timeout_ms ?? commandConfig.timeoutMs;
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs <= 0)
  ) {
    throw new Error(
      `${projectConfig}: scripted.commands.${name}.timeout_ms must be a positive integer`,
    );
  }
  if (commandConfig.cwd !== undefined && typeof commandConfig.cwd !== 'string') {
    throw new Error(`${projectConfig}: scripted.commands.${name}.cwd must be a string`);
  }
  if (commandConfig.runtime !== undefined && !isScriptedCommandRuntime(commandConfig.runtime)) {
    throw new Error(`${projectConfig}: scripted.commands.${name}.runtime must be "self-managed"`);
  }
}

export function validateScriptedConfig(projectJson: RawProjectJson, projectConfig: string): void {
  const cfg = projectJson.scripted;
  if (!cfg) return;
  if (!isPlainObject(cfg)) {
    throw new Error(`${projectConfig}: scripted must be an object`);
  }
  if (cfg.commands === undefined) return;
  if (!isPlainObject(cfg.commands)) {
    throw new Error(`${projectConfig}: scripted.commands must be an object`);
  }
  for (const [name, commandConfig] of Object.entries(cfg.commands)) {
    validateScriptedCommand(name, commandConfig, projectConfig);
  }
}
