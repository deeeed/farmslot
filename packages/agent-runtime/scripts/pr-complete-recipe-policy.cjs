'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * `pr-complete` is a PR comment, rebase, and CI closeout flow whose checklist
 * allows skipping recipe revalidation. Strip `artifacts/recipe.json` whenPresent
 * rules while preserving non-recipe rules (such as review subtask rules).
 * @param {Array<{ path?: string }> | undefined} rules
 */
function stripRecipeWhenPresentRules(rules) {
  return (rules ?? []).filter((rule) => rule?.path !== 'artifacts/recipe.json');
}

/**
 * True when this task recorded its own recipe run rather than inheriting one
 * from its family via `inherited-family-package`.
 * @param {string} taskDir
 */
function hasFreshTaskLocalRecipeRun(taskDir) {
  const pointerPath = path.join(taskDir, 'artifacts', 'latest-valid-recipe-run.json');
  if (!fs.existsSync(pointerPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(pointerPath, 'utf8'));
    return (
      Boolean(parsed) &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      parsed.version === 1 &&
      typeof parsed.relativeArtifactRoot === 'string' &&
      parsed.source !== 'inherited-family-package'
    );
  } catch {
    return false;
  }
}

/**
 * Return the effective `whenPresent` rules for a terminal contract, stripping
 * `artifacts/recipe.json` rules for `pr-complete` (including already-frozen
 * contracts on disk).
 * @param {{ flowType?: string, whenPresent?: Array<{ path?: string }> } | null | undefined} contract
 */
function effectiveWhenPresentRules(contract) {
  if (!contract) return [];
  if (contract.flowType === 'review') return [];
  if (contract.flowType === 'pr-complete') return stripRecipeWhenPresentRules(contract.whenPresent);
  return contract.whenPresent ?? [];
}

/**
 * @param {{ commands: Record<string, { report?: string, artifacts: string[] }>, flowType?: string, whenPresent?: Array<{ path?: string, alsoRequire?: string[], requireRecipeQuality?: boolean, requireRecipeCoverage?: boolean }> }} contract
 * @param {string} command
 * @param {(relPath: string) => boolean} fileExists
 */
function expandedArtifactsForCommand(contract, command, fileExists) {
  const spec = contract.commands[command] ?? { artifacts: [] };
  const required = new Set(spec.artifacts);
  const whenPresent = effectiveWhenPresentRules(contract);
  for (const rule of whenPresent) {
    if (!rule.path || !fileExists(rule.path)) continue;
    for (const relPath of rule.alsoRequire ?? []) required.add(relPath);
  }
  return {
    report: spec.report,
    artifacts: [...required],
    requireRecipeQuality: whenPresent.some(
      (rule) => rule.path && fileExists(rule.path) && rule.requireRecipeQuality,
    ),
    requireRecipeCoverage: whenPresent.some(
      (rule) => rule.path && fileExists(rule.path) && rule.requireRecipeCoverage,
    ),
  };
}

/**
 * Return whether recipe-package validation should run for the given terminal
 * contract and task directory. Reviewers judge worker proof without enforcing
 * it on their own terminal mark, and `pr-complete` enforces recipe checks only
 * when the task recorded a fresh task-local recipe run.
 * @param {{ flowType?: string } | null | undefined} contract
 * @param {string} taskDir
 */
function shouldEnforceRecipeContract(contract, taskDir) {
  if (contract?.flowType === 'review') return false;
  return contract?.flowType !== 'pr-complete' || hasFreshTaskLocalRecipeRun(taskDir);
}

/**
 * Return whether `mark complete` should refuse unselected attempts in
 * `artifacts/recipe-runs/`.
 * @param {string | undefined} flowType
 */
function shouldAssertRecipeAttemptSelected(flowType) {
  return flowType !== 'review' && flowType !== 'qa' && flowType !== 'pr-complete';
}

module.exports = {
  stripRecipeWhenPresentRules,
  hasFreshTaskLocalRecipeRun,
  effectiveWhenPresentRules,
  expandedArtifactsForCommand,
  shouldEnforceRecipeContract,
  shouldAssertRecipeAttemptSelected,
};
