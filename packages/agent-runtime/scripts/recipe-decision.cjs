'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { validateEvidenceManifest, evidenceManifestArtifacts } = require('./evidence-manifest.cjs');
const {
  isProofMeasurementContract,
  resolveWorkerTerminalArtifactPath,
  shouldEnforceRecipeContract,
} = require('./worker-terminal-contract.cjs');

const RECIPE_DECISION_REL = 'artifacts/recipe-decision.json';
const RECIPE_ARTIFACT_REL = 'artifacts/recipe.json';
const EVIDENCE_MANIFEST_REL = 'artifacts/evidence-manifest.json';

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyStringArray(value) {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((entry) => typeof entry === 'string' && entry.trim().length > 0)
  );
}

/**
 * Validate `artifacts/recipe-decision.json` against the single worker terminal contract schema,
 * reporting all schema errors in one pass with concrete expected field types.
 *
 * @param {unknown} decision
 * @param {{ hasRecipe?: boolean, requireRecipeFile?: boolean }} [options]
 * @returns {string[]}
 */
function validateRecipeDecision(decision, options = {}) {
  const issues = [];
  if (!isRecord(decision)) {
    return [`${RECIPE_DECISION_REL}: expected object`];
  }
  if (decision.version !== 1) {
    issues.push(`${RECIPE_DECISION_REL}.version: expected 1`);
  }
  if (typeof decision.required !== 'boolean') {
    issues.push(`${RECIPE_DECISION_REL}.required: expected boolean`);
  }
  if (typeof decision.reason !== 'string' || !decision.reason.trim()) {
    issues.push(`${RECIPE_DECISION_REL}.reason: expected non-empty string`);
  }
  if (!isNonEmptyStringArray(decision.actionsChecked)) {
    issues.push(`${RECIPE_DECISION_REL}.actionsChecked: expected non-empty string array`);
  }
  if (!isNonEmptyStringArray(decision.claims)) {
    issues.push(`${RECIPE_DECISION_REL}.claims: expected non-empty string array`);
  }
  if (decision.recipePath !== undefined && decision.recipePath !== RECIPE_ARTIFACT_REL) {
    issues.push(`${RECIPE_DECISION_REL}.recipePath: expected ${RECIPE_ARTIFACT_REL} when set`);
  }
  if (options.requireRecipeFile === true && decision.required === true && !options.hasRecipe) {
    issues.push(`${RECIPE_DECISION_REL} requires a recipe but ${RECIPE_ARTIFACT_REL} is missing`);
  }
  if (decision.required === false && options.hasRecipe === true) {
    issues.push(
      `${RECIPE_DECISION_REL} says recipe is not required but ${RECIPE_ARTIFACT_REL} exists`,
    );
  }
  if (decision.required === true && decision.recipePath !== RECIPE_ARTIFACT_REL) {
    issues.push(
      `${RECIPE_DECISION_REL}.recipePath: required recipes must declare ${RECIPE_ARTIFACT_REL}`,
    );
  }
  return issues;
}

/**
 * Validate `artifacts/recipe-decision.json` under `taskDir` if present.
 *
 * @param {string} taskDir
 * @param {{ hasRecipe?: boolean, requireRecipeFile?: boolean }} [options]
 * @returns {string[]}
 */
function validateRecipeDecisionFile(taskDir, options = {}) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(taskDir, RECIPE_DECISION_REL), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return [`${RECIPE_DECISION_REL}: invalid JSON (${error.message})`];
  }
  return validateRecipeDecision(parsed, options);
}

/**
 * Validate existing `artifacts/recipe-decision.json` and `artifacts/evidence-manifest.json`
 * early on progress or terminal success marks, reporting all schema issues in one pass.
 *
 * @param {{ taskDir: string, contract: unknown, isTerminalSuccess: boolean, taskFileExists: (taskDir: string, rel: string) => boolean }} params
 * @returns {{ decisionIssues: string[], manifestIssues: string[] }}
 */
function validateEarlyArtifactSchemas({ taskDir, contract, isTerminalSuccess, taskFileExists }) {
  if (isProofMeasurementContract(contract) || !shouldEnforceRecipeContract(contract, taskDir)) {
    return { decisionIssues: [], manifestIssues: [] };
  }
  const decisionIssues = validateRecipeDecisionFile(taskDir, {
    hasRecipe: taskFileExists(taskDir, RECIPE_ARTIFACT_REL),
    requireRecipeFile: isTerminalSuccess,
  });
  const paths = new Set([
    EVIDENCE_MANIFEST_REL,
    resolveWorkerTerminalArtifactPath(
      taskDir,
      EVIDENCE_MANIFEST_REL,
      contract?.recordedEvidenceContractVersion ?? 0,
    ),
  ]);
  const manifestIssues = [];
  for (const file of paths) {
    let bytes;
    try {
      bytes = fs.readFileSync(path.join(taskDir, file), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    let manifest;
    try {
      manifest = JSON.parse(bytes);
    } catch (error) {
      manifestIssues.push(`${file}: invalid JSON: ${error.message}`);
      continue;
    }
    const fileIssues = isTerminalSuccess
      ? evidenceManifestArtifacts(manifest, path.posix.dirname(file), (ref) =>
          taskFileExists(taskDir, ref),
        ).issues
      : validateEvidenceManifest(manifest);
    manifestIssues.push(...fileIssues.map((issue) => `${file}: ${issue}`));
  }
  return { decisionIssues, manifestIssues };
}

module.exports = {
  RECIPE_DECISION_REL,
  validateRecipeDecision,
  validateRecipeDecisionFile,
  validateEarlyArtifactSchemas,
};
