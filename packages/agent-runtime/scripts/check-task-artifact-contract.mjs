#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { evidenceManifestArtifacts, normalizeArtifactPath } = require('./evidence-manifest.cjs');
const {
  expandedArtifactsForCommand,
  isProofMeasurementContract,
  isProofMeasurementTask,
  resolveWorkerTerminalArtifactPath,
  shouldEnforceRecipeContract,
  deterministicChecks,
} = require('./worker-terminal-contract.cjs');
const {
  SUBTASK_INDEX_REL,
  completingParentSignal,
  openSubtaskUnits,
} = require('./subtask-unit.cjs');
const proofArtifacts = require('./proof-artifacts.cjs');
const checklistOrder = require('./checklist-order.cjs');
const { resolveChecklistTarget } = require('./checklist-target.cjs');
const { acceptanceContractIssues, readAcceptanceLedger } = require('./acceptance-ledger.cjs');
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspaceProtocolRoot = path.resolve(packageRoot, '../protocol');

function isMissingWorkspaceProtocolBuild(error, output) {
  return (
    error?.code === 'ERR_MODULE_NOT_FOUND' &&
    path.basename(path.dirname(packageRoot)) === 'packages' &&
    existsSync(path.join(workspaceProtocolRoot, 'package.json')) &&
    !existsSync(path.join(workspaceProtocolRoot, output))
  );
}

let sharedRecipeQualityValidator = null;
let sharedRecipeDocumentValidator = null;
let sharedRecipeArtifactPackageValidator = null;
let sharedResolvedRecipeArtifactPath = null;
// Keep the source-checkout fallback pinned to the canonical Recipe v1 schema.
const RECIPE_SCHEMA_URL = 'https://farmslot.io/schemas/recipe-v1.schema.json';
try {
  const qualityProtocol = await import('@farmslot/protocol/contracts/recipes');
  if (typeof qualityProtocol.isRecipeQualityArtifact !== 'function') {
    throw new Error('installed @farmslot/protocol does not export isRecipeQualityArtifact');
  }
  sharedRecipeQualityValidator = qualityProtocol.isRecipeQualityArtifact;
} catch (error) {
  if (!isMissingWorkspaceProtocolBuild(error, 'dist/contracts/recipes.js')) throw error;
  // Source checkouts run this script before @farmslot/protocol has emitted dist/.
  // Keep strict local validation instead of downgrading to the historical loose gate.
  if (process.env.FARMSLOT_DEBUG_AGENT_RUNTIME) {
    console.warn(`[agent-runtime] using local RecipeQualityArtifact fallback: ${error.message}`);
  }
}
let recipeProtocol = null;
if (process.env.FARMSLOT_TEST_DISABLE_RECIPE_PROTOCOL !== '1') {
  try {
    recipeProtocol = await import('@farmslot/protocol/recipe');
  } catch (error) {
    if (!isMissingWorkspaceProtocolBuild(error, 'dist/recipe/index.js')) throw error;
    if (process.env.FARMSLOT_DEBUG_AGENT_RUNTIME) {
      console.warn(`[agent-runtime] shared Recipe v1 validator unavailable: ${error.message}`);
    }
  }
}
if (recipeProtocol) {
  for (const api of [
    'validateRecipeDocument',
    'validateRecipeArtifactPackage',
    'resolvedRecipeArtifactPath',
  ]) {
    if (typeof recipeProtocol[api] !== 'function') {
      throw new Error(`installed @farmslot/protocol does not export ${api}`);
    }
  }
  const compatibilityProbe = recipeProtocol.validateRecipeDocument({
    $schema: RECIPE_SCHEMA_URL,
    description: 'Validate the canonical Recipe v1 envelope.',
    workflow: {
      entry: 'done',
      nodes: { done: { action: 'end', status: 'pass' } },
    },
  });
  const incompatibleFinding = compatibilityProbe?.findings?.find(
    (finding) => finding?.severity === 'error',
  );
  if (incompatibleFinding) {
    throw new Error(
      `installed @farmslot/protocol rejects canonical Recipe v1 (${incompatibleFinding.code})`,
    );
  }
  sharedRecipeDocumentValidator = recipeProtocol.validateRecipeDocument;
  sharedRecipeArtifactPackageValidator = recipeProtocol.validateRecipeArtifactPackage;
  sharedResolvedRecipeArtifactPath = recipeProtocol.resolvedRecipeArtifactPath;
}

const scriptPath = fileURLToPath(import.meta.url);
const isMain =
  Boolean(process.argv[1]) &&
  (() => {
    try {
      return realpathSync(path.resolve(process.argv[1])) === realpathSync(scriptPath);
    } catch {
      return path.resolve(process.argv[1]) === scriptPath;
    }
  })();

let taskDir = isMain ? process.argv[2] : undefined;
const rawArgs = isMain ? process.argv.slice(3) : [];
const flags = new Set();
let contractPath;
let terminalCommand;
let proofChecklist;
let proofSignal;
for (let i = 0; i < rawArgs.length; i += 1) {
  const arg = rawArgs[i];
  if (arg === '--contract') {
    contractPath = rawArgs[i + 1];
    i += 1;
    continue;
  }
  if (arg === '--terminal') {
    terminalCommand = rawArgs[i + 1];
    i += 1;
    continue;
  }
  // The caller's selection, when it has one: `mark --checklist X --signal Y`
  // completes X and keeps its claims in Y, which the manifest need not name.
  if (arg === '--proof-checklist') {
    proofChecklist = rawArgs[i + 1];
    i += 1;
    continue;
  }
  if (arg === '--proof-signal') {
    proofSignal = rawArgs[i + 1];
    i += 1;
    continue;
  }
  flags.add(arg);
}

if (isMain && !taskDir) {
  console.error(
    'usage: check-task-artifact-contract.mjs <task-dir> [--contract path] [--terminal complete|no-change|blocked] [--require-recipe-quality-if-recipe] [--require-recipe-coverage-if-recipe] [--require-acceptance-status] [--require-learnings] [--skip-learnings]',
  );
  process.exit(2);
}

let issues = [];
// Issues the worker settles by refreshing its proof, not by producing what is missing or wrong.
const recoverableIssues = new Set();

function fileExists(rel) {
  try {
    return statSync(resolveTaskArtifactPath(rel)).isFile();
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
    return false;
  }
}

function readText(rel) {
  try {
    return readFileSync(resolveTaskArtifactPath(rel), 'utf8');
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
    return null;
  }
}

function isMissingPathError(error) {
  return error && typeof error === 'object' && error.code === 'ENOENT';
}

function resolveTaskArtifactPath(rel) {
  const root = realpathSync(taskDir);
  const candidate = realpathSync(path.resolve(taskDir, publicationArtifactPath(rel)));
  const relative = path.relative(root, candidate);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`${rel} resolves outside the task directory`);
  }
  return candidate;
}

function publicationArtifactPath(rel) {
  const version = terminalContract ? (terminalContract.recordedEvidenceContractVersion ?? 0) : 1;
  return resolveWorkerTerminalArtifactPath(taskDir, rel, version);
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isStringArray(value) {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function isNonEmptyStringArray(value) {
  return (
    isStringArray(value) && value.length > 0 && value.every((entry) => entry.trim().length > 0)
  );
}

function isRecipeQualityArtifactFallback(value) {
  if (!isRecord(value)) return false;
  if (value.version !== 1) return false;
  if (!['pass', 'warn', 'fail'].includes(value.verdict)) return false;
  if (!isRecord(value.compact)) return false;
  if (!['PASS', 'WARN', 'FAIL'].includes(value.compact.verdict)) return false;
  if (!isStringArray(value.compact.reasons)) return false;
  if (!isStringArray(value.compact.better_version_guidance)) return false;
  if (!isRecord(value.dimensions)) return false;
  for (const dimension of Object.values(value.dimensions)) {
    if (!isRecord(dimension)) return false;
    if (!['pass', 'warn', 'fail', 'not_applicable'].includes(dimension.status)) return false;
    if (typeof dimension.reason !== 'string') return false;
    if (!isStringArray(dimension.evidence)) return false;
  }
  for (const key of ['structural_findings', 'contextual_findings']) {
    if (!Array.isArray(value[key])) return false;
    for (const finding of value[key]) {
      if (!isRecord(finding)) return false;
      if (typeof finding.code !== 'string' || typeof finding.message !== 'string') return false;
      if (finding.dimension != null && typeof finding.dimension !== 'string') return false;
      if (finding.evidence != null && !isStringArray(finding.evidence)) return false;
    }
  }
  if (!isStringArray(value.suggested_recipe_delta)) return false;
  if (!isRecord(value.training_fields)) return false;
  const fields = value.training_fields;
  if (fields.farm != null && typeof fields.farm !== 'string') return false;
  if (fields.project != null && typeof fields.project !== 'string') return false;
  if (
    fields.flow_type != null &&
    !['fix-bug', 'review-pr', 'dev', 'pr-complete', 'update-branch'].includes(fields.flow_type)
  )
    return false;
  if (fields.task_type != null && typeof fields.task_type !== 'string') return false;
  if (fields.claim_is_visual != null && typeof fields.claim_is_visual !== 'boolean') return false;
  if (
    fields.proof_mode != null &&
    !['logs', 'state', 'trace', 'screenshot', 'mixed', 'unknown'].includes(fields.proof_mode)
  )
    return false;
  if (fields.anti_patterns != null && !isStringArray(fields.anti_patterns)) return false;
  if (fields.good_patterns != null && !isStringArray(fields.good_patterns)) return false;
  if (!isRecord(value.meta)) return false;
  const meta = value.meta;
  if (
    ![
      'worker',
      'gateway',
      'fallback:recipe-coverage',
      'fallback:recipe-json',
      'fallback:report',
      'fallback:missing',
    ].includes(meta.producer)
  )
    return false;
  if (typeof meta.fallback_used !== 'boolean') return false;
  if (typeof meta.legacy_task !== 'boolean') return false;
  if (typeof meta.artifact_required !== 'boolean') return false;
  if (!isStringArray(meta.source_signals)) return false;
  if (
    meta.fallback_source != null &&
    ![
      'fallback:recipe-coverage',
      'fallback:recipe-json',
      'fallback:report',
      'fallback:missing',
    ].includes(meta.fallback_source)
  )
    return false;
  return true;
}

function isRecipeQualityArtifactStrict(value) {
  const validator = sharedRecipeQualityValidator ?? isRecipeQualityArtifactFallback;
  return validator(value);
}

function validateRecipeQualityArtifact() {
  const relPath = 'artifacts/recipe-quality.json';
  if (!fileExists(relPath)) return;
  const text = readText(relPath) ?? '';
  let artifact;
  try {
    artifact = JSON.parse(text);
  } catch (error) {
    issues.push(`recipe-quality.json: invalid JSON: ${error.message}`);
    return;
  }
  if (!isRecord(artifact)) {
    issues.push('recipe-quality.json: expected object');
    return;
  }
  if (!isRecipeQualityArtifactStrict(artifact)) {
    issues.push('recipe-quality.json: does not match RecipeQualityArtifact contract');
  }
}

function validateRecipeDocumentArtifact() {
  const authoredRecipe = readJsonArtifact('artifacts/recipe.json', 'recipe.json');
  if (authoredRecipe === undefined) return;
  validateRecipeDocumentValue(authoredRecipe, 'recipe.json', { skipRecipeCallResolution: true });

  let packageRoot = 'artifacts/recipe-run';
  const pointerValue = readJsonArtifact(
    'artifacts/latest-valid-recipe-run.json',
    'latest-valid-recipe-run.json',
  );
  if (pointerValue !== undefined) {
    const pointer = recipeProtocol?.sanitizeLatestValidRecipeRunPointer?.(pointerValue);
    if (!pointer) {
      issues.push(
        'latest-valid-recipe-run.json: invalid pointer or current @farmslot/protocol is unavailable',
      );
      return;
    }
    packageRoot = `artifacts/${pointer.relativeArtifactRoot}`;
  }
  // QA registers its smoke package in qa-result, independently of managed task selection.
  // This locates the existing execution; QA admission still verifies the full frozen suite.
  const qaResult = readJsonArtifact('artifacts/qa-result.json', 'qa-result.json');
  if (qaResult !== undefined) {
    const smokePackage =
      isRecord(qaResult) &&
      qaResult.version === 1 &&
      isRecord(qaResult.packages) &&
      isRecord(qaResult.smoke) &&
      typeof qaResult.smoke.caseId === 'string'
        ? qaResult.packages[qaResult.smoke.caseId]
        : undefined;
    const smokeRecipe =
      typeof smokePackage === 'string'
        ? normalizeArtifactPath(`${smokePackage}/recipe.json`, false)
        : null;
    if (!smokeRecipe) {
      issues.push(
        'qa-result.json: the registered smoke package must identify a confined relative directory',
      );
      return;
    }
    packageRoot = path.posix.dirname(smokeRecipe);
  } else if (
    terminalContract?.recordedEvidenceContractVersion === 1 &&
    pointerValue === undefined
  ) {
    issues.push(
      'artifacts/latest-valid-recipe-run.json is missing: run the proof with RECIPE_TASK_DIR in the same command and output under artifacts/recipe-runs/<attempt> before completing.',
    );
    return;
  }
  const recipe = readJsonArtifact(`${packageRoot}/recipe.json`, 'recipe-run/recipe.json');
  if (recipe === undefined) {
    issues.push(`${packageRoot}/recipe.json is missing`);
    return;
  }
  if (canonicalJson(authoredRecipe) !== canonicalJson(recipe)) {
    issues.push(`${packageRoot}/recipe.json does not match artifacts/recipe.json`);
  }
  const manifest = readJsonArtifact(
    `${packageRoot}/artifact-manifest.json`,
    'recipe-run/artifact-manifest.json',
  );
  const summary = readJsonArtifact(`${packageRoot}/summary.json`, 'recipe-run/summary.json');
  const trace = readJsonArtifact(`${packageRoot}/trace.json`, 'recipe-run/trace.json');
  const recipeResolution = readJsonArtifact(
    `${packageRoot}/recipe-resolution.json`,
    'recipe-run/recipe-resolution.json',
  );
  const resolvedRecipes = {};
  if (isRecord(recipeResolution) && Array.isArray(recipeResolution.dependencies)) {
    for (const dependency of recipeResolution.dependencies) {
      if (!isRecord(dependency)) continue;
      const artifact = resolvedRecipeArtifactPath(dependency.digest);
      if (!artifact) continue;
      const document = readJsonArtifact(`${packageRoot}/${artifact}`, `recipe-run/${artifact}`);
      if (document !== undefined) resolvedRecipes[String(dependency.digest)] = document;
    }
  }
  if (!sharedRecipeArtifactPackageValidator) {
    issues.push(
      'recipe-run package validation requires built @farmslot/protocol; build the protocol package and retry',
    );
    return;
  }
  const result = sharedRecipeArtifactPackageValidator({
    recipe,
    manifest,
    summary,
    trace,
    recipeResolution,
    resolvedRecipes,
    artifactPaths: listArtifactPaths(path.join(taskDir, packageRoot)),
  });
  for (const finding of result.findings) {
    if (finding.severity === 'error') {
      issues.push(`${finding.code} ${finding.path}: ${finding.message}`);
    }
  }
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.entries(value)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function resolvedRecipeArtifactPath(digest) {
  if (sharedResolvedRecipeArtifactPath) return sharedResolvedRecipeArtifactPath(digest);
  if (typeof digest !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(digest)) return undefined;
  return `resolved-recipes/${digest.slice('sha256:'.length)}.recipe.json`;
}

function readJsonArtifact(relPath, label) {
  if (!fileExists(relPath)) return undefined;
  const text = readText(relPath) ?? '';
  try {
    return JSON.parse(text);
  } catch (error) {
    issues.push(`${label}: invalid JSON: ${error.message}`);
    return undefined;
  }
}

function validateRecipeDocumentValue(recipe, label, options) {
  if (sharedRecipeDocumentValidator) {
    const result = sharedRecipeDocumentValidator(recipe, options);
    for (const finding of result.findings) {
      if (finding.severity === 'error') {
        issues.push(`${label}: ${finding.code} ${finding.path}: ${finding.message}`);
      }
    }
    return;
  }
  if (!isRecord(recipe)) {
    issues.push(`${label}: expected object`);
    return;
  }
  const allowedRootFields = new Set([
    '$schema',
    'title',
    'description',
    'paramsSchema',
    'proofTargets',
    'workflow',
  ]);
  for (const field of Object.keys(recipe)) {
    if (!allowedRootFields.has(field))
      issues.push(`${label}: unsupported top-level field ${field}`);
  }
  if (recipe.$schema !== RECIPE_SCHEMA_URL) {
    issues.push(`${label}: $schema must equal ${RECIPE_SCHEMA_URL}`);
  }
  if (typeof recipe.description !== 'string' || !recipe.description.trim()) {
    issues.push(`${label}: description must be a non-empty string`);
  }
  if (!isRecord(recipe.workflow)) {
    issues.push(`${label}: workflow is required`);
    return;
  }
  const workflow = recipe.workflow;
  if (typeof workflow.entry !== 'string' || !workflow.entry.trim()) {
    issues.push(`${label}: workflow.entry must be a non-empty string`);
  }
  if (!isRecord(workflow.nodes) || Object.keys(workflow.nodes).length === 0) {
    issues.push(`${label}: workflow.nodes must be a non-empty object`);
    return;
  }
  for (const [nodeId, node] of Object.entries(workflow.nodes)) {
    if (!isRecord(node) || typeof node.action !== 'string' || !node.action.trim()) {
      issues.push(`${label}: workflow.nodes.${nodeId}.action must be a non-empty string`);
      continue;
    }
    if (node.action !== 'end' && (typeof node.intent !== 'string' || !node.intent.trim())) {
      issues.push(`${label}: workflow.nodes.${nodeId}.intent must be a non-empty string`);
    }
  }
}

function listArtifactPaths(root) {
  if (!existsSync(root)) return [];
  const paths = [];
  const visit = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(path.join(dir, entry.name), relative);
      else if (entry.isFile()) paths.push(relative);
    }
  };
  visit(root, '');
  return paths.sort();
}

const NO_RERUN_DECISION_PATHS = [
  'artifacts/no-rerun.md',
  'artifacts/no-rerun.json',
  'artifacts/no-rerun-decision.md',
  'artifacts/no-rerun-decision.json',
  'artifacts/recipe-no-rerun.md',
  'artifacts/recipe-no-rerun.json',
];

function normalizeRemoteIdentity(raw, cwd) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return null;
  if (/^(?:https?|ssh|git):\/\//u.test(trimmed) || /^[^@\s]+@[^:\s]+:/u.test(trimmed)) {
    return trimmed
      .replace(/^git@([^:]+):/u, 'https://$1/')
      .replace(/^ssh:\/\/git@/u, 'https://')
      .replace(/\.git$/u, '')
      .toLowerCase();
  }
  const resolved = path.resolve(cwd, trimmed);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Bounded O(1) checkout metadata for `cwd`: common git dir, toplevel, optional origin URL, and HEAD.
 * Works on shallow clones without walking commit history. Null outside Git.
 */
function gitCheckoutIdentity(cwd) {
  const rev = spawnSync(
    'git',
    ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel', 'HEAD'],
    { cwd, encoding: 'utf8' },
  );
  if (rev.status !== 0) return null;
  const [rawCommon, rawTop, rawHead] = rev.stdout.trim().split('\n');
  const sha = (rawHead || '').trim().toLowerCase();
  if (!rawCommon || !rawTop || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(sha)) return null;
  const toReal = (target) => {
    try {
      return realpathSync(target);
    } catch {
      return path.resolve(target);
    }
  };
  const commonDir = toReal(rawCommon);
  const toplevel = toReal(rawTop);
  const remote = spawnSync('git', ['config', '--get', 'remote.origin.url'], {
    cwd: toplevel,
    encoding: 'utf8',
  });
  const origin = remote.status === 0 ? normalizeRemoteIdentity(remote.stdout, toplevel) : null;
  return { commonDir, toplevel, origin, head: sha };
}

function sameRepository(left, right) {
  if (left.commonDir === right.commonDir) return true;
  if (left.origin && right.origin && left.origin === right.origin) return true;
  if (left.origin && (left.origin === right.toplevel || left.origin === right.commonDir))
    return true;
  if (right.origin && (right.origin === left.toplevel || right.origin === left.commonDir))
    return true;
  return false;
}

const RUNNER_SOURCE_FIELDS = ['sourceCommit', 'sourceDirty', 'sourceRoot'];

const AFFIRMATIVE_NO_RERUN_DECISIONS = new Set([
  'no-rerun',
  'no_rerun',
  'skip-rerun',
  'skip_rerun',
]);

function normalizeDecisionToken(raw) {
  return typeof raw === 'string' ? raw.trim().toLowerCase().replace(/\s+/gu, '-') : '';
}

function isAffirmativeNoRerunJson(value) {
  if (!isRecord(value)) return false;
  if (typeof value.reason !== 'string' || !value.reason.trim()) return false;
  if (value.rerun === true || value.noRerun === false || value.no_rerun === false) return false;
  let decisionAffirmative = false;
  if (value.decision !== undefined) {
    if (typeof value.decision !== 'string') return false;
    const normalized = normalizeDecisionToken(value.decision);
    if (!AFFIRMATIVE_NO_RERUN_DECISIONS.has(normalized)) return false;
    decisionAffirmative = true;
  }
  return (
    decisionAffirmative ||
    value.rerun === false ||
    value.noRerun === true ||
    value.no_rerun === true
  );
}

function isAffirmativeNoRerunMarkdown(text) {
  if (/\b(?:please|must|should|need(?:s)?\s+to)\s+rerun\b/iu.test(text)) return false;
  let hasAffirmative = false;
  let hasReason = false;
  let inReasonSection = false;
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line === '---') continue;
    if (/^#{1,6}\s+reason\b/iu.test(line)) {
      inReasonSection = true;
      continue;
    }
    if (/^#{1,6}\s+/u.test(line)) {
      inReasonSection = false;
      continue;
    }
    const kvMatch = line.match(
      /^(?:[-*]\s*)?(?:\*\*)?(decision|rerun|no[-_]?rerun|reason)(?:\*\*)?\s*[:=]\s*(?:\*\*)?(.+?)(?:\*\*)?$/iu,
    );
    if (kvMatch) {
      inReasonSection = false;
      const key = kvMatch[1].toLowerCase().replace(/[-_]/gu, '');
      const val = kvMatch[2].trim();
      const lowerVal = normalizeDecisionToken(val.replace(/^['"`]|['"`]$/gu, ''));
      if (key === 'decision') {
        if (!AFFIRMATIVE_NO_RERUN_DECISIONS.has(lowerVal)) return false;
        hasAffirmative = true;
      } else if (key === 'rerun') {
        if (lowerVal === 'false' || lowerVal === 'no') hasAffirmative = true;
        else return false;
      } else if (key === 'norerun') {
        if (lowerVal === 'true' || lowerVal === 'yes') hasAffirmative = true;
        else return false;
      } else if (key === 'reason') {
        if (val.replace(/^['"`]|['"`]$/gu, '').trim().length > 0) hasReason = true;
      }
      continue;
    }
    if (inReasonSection && line.length > 0) {
      hasReason = true;
    }
  }
  return hasAffirmative && hasReason;
}

function hasExplicitNoRerunDecision() {
  for (const relPath of NO_RERUN_DECISION_PATHS) {
    if (!fileExists(relPath)) continue;
    const text = readText(relPath);
    const trimmed = text?.trim() ?? '';
    if (!trimmed) continue;
    if (relPath.endsWith('.json') || trimmed.startsWith('{')) {
      try {
        if (isAffirmativeNoRerunJson(JSON.parse(trimmed))) return true;
      } catch {
        // Malformed JSON does not qualify as a valid no-rerun decision artifact.
      }
      continue;
    }
    if (isAffirmativeNoRerunMarkdown(trimmed)) return true;
  }
  if (fileExists('artifacts/recipe-decision.json')) {
    const text = readText('artifacts/recipe-decision.json');
    try {
      if (isAffirmativeNoRerunJson(JSON.parse(text ?? ''))) return true;
    } catch {
      // Malformed recipe-decision.json is already reported by its own validator.
    }
  }
  return false;
}

function resolveSelectedRecipeRootFromPointer() {
  if (!fileExists('artifacts/latest-valid-recipe-run.json')) return null;
  const text = readText('artifacts/latest-valid-recipe-run.json');
  let pointerValue;
  try {
    pointerValue = JSON.parse(text ?? '');
  } catch {
    // Malformed latest-valid-recipe-run.json is already reported by validateRecipeDocumentArtifact.
    return null;
  }
  if (recipeProtocol?.sanitizeLatestValidRecipeRunPointer) {
    const sanitized = recipeProtocol.sanitizeLatestValidRecipeRunPointer(pointerValue);
    return sanitized?.relativeArtifactRoot ? `artifacts/${sanitized.relativeArtifactRoot}` : null;
  }
  if (
    isRecord(pointerValue) &&
    pointerValue.version === 1 &&
    typeof pointerValue.relativeArtifactRoot === 'string'
  ) {
    const normalized = normalizeArtifactPath(
      `${pointerValue.relativeArtifactRoot}/product-provenance.json`,
      false,
    );
    if (normalized) return path.posix.dirname(normalized);
  }
  return null;
}

/** SHA fields product-provenance.json records for the selected attempt. */
function productProvenanceShas(packageRoot) {
  const provenanceRel = `${packageRoot}/product-provenance.json`;
  if (!fileExists(provenanceRel)) return [];
  const provenance = readJsonArtifact(provenanceRel, 'recipe-run/product-provenance.json');
  if (!isRecord(provenance)) return [];
  return ['git_ref', 'sourceSha']
    .map((field) => {
      const raw =
        typeof provenance[field] === 'string' ? provenance[field].trim().toLowerCase() : '';
      return /^[a-f0-9]{7,64}$/u.test(raw)
        ? { file: provenanceRel, field, recordedSha: raw }
        : null;
    })
    .filter(Boolean);
}

/** The checkout the recipe runner observed for the selected attempt; absent outside Git. */
function runnerSourceSha(packageRoot) {
  const summaryRel = `${packageRoot}/summary.json`;
  if (!fileExists(summaryRel)) return [];
  const summary = readJsonArtifact(summaryRel, 'recipe-run/summary.json');
  if (!isRecord(summary)) return [];
  // The runner writes one observation into both documents. Both omitting it is a legacy or
  // non-Git attempt; any other difference means one of them was edited or lost.
  const invocationRel = `${packageRoot}/recipe-invocation.json`;
  const invocation = fileExists(invocationRel)
    ? readJsonArtifact(invocationRel, 'recipe-run/recipe-invocation.json')
    : undefined;
  const invocationFields = isRecord(invocation) ? invocation : {};
  const recorded = RUNNER_SOURCE_FIELDS.some(
    (field) => field in summary || field in invocationFields,
  );
  if (!recorded) return [];
  const differs = RUNNER_SOURCE_FIELDS.filter(
    (field) => !isRecord(invocation) || invocation[field] !== summary[field],
  );
  if (differs.length > 0) {
    issues.push(
      `evidence provenance: ${summaryRel} ${differs.join(', ')} differ from ${invocationRel}; both come from one runner observation, so re-run the recipe.`,
    );
    return [];
  }
  const recordedSha =
    typeof summary.sourceCommit === 'string' ? summary.sourceCommit.toLowerCase() : '';
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(recordedSha)) {
    issues.push(
      `evidence provenance: ${summaryRel} records source fields without a valid sourceCommit; re-run the recipe.`,
    );
    return [];
  }
  // The checkout the runner observed, relative to the attempt.
  const sourceRoot =
    typeof summary.sourceRoot === 'string'
      ? path.resolve(taskDir, packageRoot, summary.sourceRoot)
      : undefined;
  return [
    {
      file: summaryRel,
      field: 'sourceCommit',
      recordedSha,
      dirty: summary.sourceDirty !== false,
      sourceRoot,
    },
  ];
}

function validateEvidenceProvenanceFreshness(overrideHeadSha) {
  const packageRoot = resolveSelectedRecipeRootFromPointer();
  if (!packageRoot) return;
  const runner = runnerSourceSha(packageRoot);
  // The harness writes product-provenance.json from the same target checkout as the runner.
  const sourceRoot = runner[0]?.sourceRoot;
  const shaFields = [
    ...productProvenanceShas(packageRoot).map((entry) => ({ ...entry, sourceRoot })),
    ...runner,
  ];
  if (shaFields.length === 0) return;
  const override =
    typeof overrideHeadSha === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/iu.test(overrideHeadSha)
      ? overrideHeadSha.toLowerCase()
      : undefined;
  const task = gitCheckoutIdentity(taskDir);
  const taskHead = override ?? task?.head ?? null;
  // Any clone or worktree of the task's repository answers to the task's publication head. Only a
  // checkout of another repository answers to its own HEAD: the task records no target binding to
  // corroborate it further.
  let resolvedSourceRoot = null;
  if (sourceRoot) {
    try {
      resolvedSourceRoot = realpathSync(sourceRoot);
    } catch {
      resolvedSourceRoot = path.resolve(sourceRoot);
    }
  }
  const observed =
    sourceRoot && task && resolvedSourceRoot === task.toplevel
      ? task
      : sourceRoot
        ? gitCheckoutIdentity(sourceRoot)
        : null;
  const sourceHead =
    observed && task && sameRepository(observed, task) ? taskHead : (observed?.head ?? null);
  for (const entry of shaFields) entry.headSha = entry.sourceRoot ? sourceHead : taskHead;
  // A recorded checkout that no longer resolves cannot bind the attempt to any head.
  const unreadable = shaFields.filter((entry) => entry.sourceRoot && !entry.headSha);
  const checked = shaFields.filter((entry) => entry.headSha);
  const mismatched = checked.filter(({ recordedSha, headSha }) =>
    recordedSha.length === headSha.length
      ? recordedSha !== headSha
      : !headSha.startsWith(recordedSha),
  );
  // Runner provenance at HEAD binds the attempt only when its tracked tree was clean.
  const dirtyAtHead = checked.filter((entry) => entry.dirty && !mismatched.includes(entry));
  const stale = mismatched.length + dirtyAtHead.length + unreadable.length;
  if (stale > 0 && !hasExplicitNoRerunDecision()) {
    for (const { file, sourceRoot } of unreadable) {
      issues.push(
        `stale evidence provenance: ${file} records sourceRoot ${sourceRoot}, which is not a readable Git checkout; re-run the recipe or record an explicit no-rerun decision (e.g. artifacts/no-rerun.md).`,
      );
    }
    for (const { file, field, recordedSha, headSha } of mismatched) {
      const issue = `stale evidence provenance: ${file} records ${field}=${recordedSha} which does not match current HEAD ${headSha}; re-run the recipe on HEAD or record an explicit no-rerun decision (e.g. artifacts/no-rerun.md).`;
      issues.push(issue);
      recoverableIssues.add(issue);
    }
    for (const { file, recordedSha } of dirtyAtHead) {
      issues.push(
        `stale evidence provenance: ${file} records sourceDirty=true at sourceCommit=${recordedSha}; the attempt ran with uncommitted tracked changes. Re-run the recipe on a clean HEAD or record an explicit no-rerun decision (e.g. artifacts/no-rerun.md).`,
      );
    }
  }
}

function receiptTimestampMs(receipt) {
  for (const field of ['finishedAt', 'startedAt']) {
    if (typeof receipt[field] === 'string' && receipt[field].trim()) {
      const parsed = Date.parse(receipt[field]);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return typeof receipt.mtimeMs === 'number' && Number.isFinite(receipt.mtimeMs)
    ? receipt.mtimeMs
    : 0;
}

function receiptChecklistRank(checklist) {
  if (typeof checklist !== 'string') return 0;
  if (/^CI-FIX\.md$/i.test(checklist)) return 3;
  if (/^REVIEW-FIX\.md$/i.test(checklist)) return 2;
  if (/^CHECKLIST\.md$/i.test(checklist)) return 1;
  return 1;
}

function compareReceiptRecency(left, right) {
  const tsDiff = receiptTimestampMs(left) - receiptTimestampMs(right);
  if (tsDiff !== 0) return tsDiff;
  const rankDiff = receiptChecklistRank(left.checklist) - receiptChecklistRank(right.checklist);
  if (rankDiff !== 0) return rankDiff;
  const stepDiff = (Number(left.stepNumber) || 0) - (Number(right.stepNumber) || 0);
  if (stepDiff !== 0) return stepDiff;
  return String(left.logPath || '').localeCompare(String(right.logPath || ''));
}

function collectFallbackDeterministicReceipts() {
  const rootDir = path.join(taskDir, 'artifacts', 'deterministic-checks');
  if (!existsSync(rootDir)) return [];
  const receipts = [];
  for (const relative of listArtifactPaths(rootDir)) {
    if (!relative.endsWith('.json')) continue;
    const relPath = `artifacts/deterministic-checks/${relative}`;
    const text = readText(relPath);
    if (!text) continue;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Unparseable deterministic receipt JSON is reported by deterministicChecks.evaluate when contracted.
      continue;
    }
    if (
      isRecord(parsed) &&
      parsed.schemaVersion === 1 &&
      typeof parsed.logPath === 'string' &&
      parsed.logPath.startsWith('artifacts/deterministic-checks/')
    ) {
      let mtimeMs = 0;
      try {
        mtimeMs = statSync(path.join(taskDir, relPath)).mtimeMs;
      } catch {
        // File existed when read; keep mtimeMs = 0 if stat fails.
      }
      receipts.push({
        reference: typeof parsed.reference === 'string' ? parsed.reference : 'deterministic-check',
        command: typeof parsed.command === 'string' ? parsed.command : '',
        logPath: parsed.logPath,
        checklist: typeof parsed.checklist === 'string' ? parsed.checklist : '',
        stepNumber: typeof parsed.stepNumber === 'number' ? parsed.stepNumber : 0,
        startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : undefined,
        finishedAt: typeof parsed.finishedAt === 'string' ? parsed.finishedAt : undefined,
        mtimeMs,
      });
    }
  }
  return receipts;
}

function selectAuthoritativeReceipts(receipts) {
  const byReference = new Map();
  for (const entry of receipts) {
    const receipt = entry.receipt ?? entry;
    const key = receipt.reference || receipt.command || receipt.logPath;
    const existing = byReference.get(key);
    if (!existing || compareReceiptRecency(existing.receipt ?? existing, receipt) <= 0) {
      byReference.set(key, entry);
    }
  }
  return [...byReference.values()];
}

function receiptExactLogMatch(text, receipt, basenameCounts) {
  if (typeof receipt.logPath !== 'string' || !receipt.logPath) return false;
  const lower = text.toLowerCase();
  if (lower.includes(receipt.logPath.toLowerCase())) return true;
  const base = path.posix.basename(receipt.logPath).toLowerCase();
  return Boolean(base) && (basenameCounts.get(base) ?? 0) === 1 && lower.includes(base);
}

function extractDeterministicLogCount(logText) {
  let summaryMatch = null;
  for (const match of logText.matchAll(
    /^\[[^\]]+\]\s+summary\s+steps=(\d+)\s+ok=(\d+)\s+failed=(\d+)\b/gm,
  )) {
    summaryMatch = match;
  }
  if (summaryMatch) {
    const total = Number(summaryMatch[1]);
    const ok = Number(summaryMatch[2]);
    if (total > 0) return { ok, total };
  }
  let ratioMatch = null;
  for (const match of logText.matchAll(
    /(?<![/\w.-])(\d+)\s*\/\s*(\d+)(?![/\w.-])\s+(?:checks?|steps?)\s+passed\b/gi,
  )) {
    ratioMatch = match;
  }
  if (ratioMatch) {
    const ok = Number(ratioMatch[1]);
    const total = Number(ratioMatch[2]);
    if (total > 0) return { ok, total };
  }
  return null;
}

const DETERMINISTIC_SECTION_HEADING_RE =
  /^#{1,6}\s+.*(?:deterministic\s+checks?|ci[:.-]local|local\s+ci|ci\s+parity)\b/i;
const DETERMINISTIC_LOCAL_ALIAS_RE =
  /(?:ci\.local_check|ci:local|ci-local|\blocal\s+ci\b|\bci\s+parity\b)/i;
const DETERMINISTIC_GENERIC_ANCHOR_RE = /\bdeterministic[- ]checks?\b/i;
const DETERMINISTIC_RATIO_SUFFIX_RE =
  /^\s*(?:deterministic\s+)?(?:checks?|steps?|gates?|passed|pass|ok|succeeded|green|failed|fail)\b/i;
const DETERMINISTIC_RATIO_PREFIX_RE =
  /(?:[:=—–-]\s*|\b(?:passed|pass|ok|steps?|checks?|gates?)\s+)$/i;
const NON_DETERMINISTIC_DATE_PREFIX_RE = /(?:\b(?:on|date|since|from|as of|at)\s+|\(\s*)$/i;
const NON_DETERMINISTIC_COUNT_LABEL_RE =
  /\b(?:unit\s+tests?|tests?|ac(?:s)?|criteria|criterion|recipe(?:\s+(?:steps?|nodes?|coverage))?|coverage|shards?)\b/i;
const IMMEDIATE_NON_DETERMINISTIC_SUFFIX_RE =
  /^\s*(?:unit\s+tests?|tests?|ac(?:s)?|criteria|criterion|recipe(?:\s+(?:steps?|nodes?|coverage))?|coverage|shards?)\b/i;

function isLocalCiReceipt(receipt) {
  return (
    receipt.reference === 'ci.local_check' ||
    (typeof receipt.command === 'string' &&
      /(?:ci\.local_check|ci:local|ci-local)/i.test(receipt.command))
  );
}

function receiptSpecificMatch(text, receipt) {
  if (isLocalCiReceipt(receipt) && DETERMINISTIC_LOCAL_ALIAS_RE.test(text)) return true;
  const tokens = [
    receipt.reference,
    receipt.command,
    typeof receipt.logPath === 'string' ? path.posix.basename(receipt.logPath) : '',
  ].filter((token) => typeof token === 'string' && token.trim().length > 0);
  const lower = text.toLowerCase();
  return tokens.some((token) => lower.includes(token.toLowerCase()));
}

function receiptGenericMatch(text, allReceipts) {
  return allReceipts.length === 1 && DETERMINISTIC_GENERIC_ANCHOR_RE.test(text);
}

function lastRegexMatchIndex(text, regex) {
  let last = -1;
  const globalRe = new RegExp(
    regex.source,
    regex.flags.includes('g') ? regex.flags : `${regex.flags}g`,
  );
  for (const match of text.matchAll(globalRe)) {
    last = match.index ?? last;
  }
  return last;
}

function extractCitedCountsFromClause(clause) {
  const cited = [];
  for (const match of clause.matchAll(/\bsteps=(\d+)\s+ok=(\d+)\b/gi)) {
    cited.push({ ok: Number(match[2]), total: Number(match[1]) });
  }
  const trimmedClause = clause.trim();
  for (const match of clause.matchAll(/(?<![/\w.-])(\d+)\s*\/\s*(\d+)(?![/\w.-])/g)) {
    const index = match.index ?? 0;
    const after = clause.slice(index + match[0].length, index + match[0].length + 32);
    if (IMMEDIATE_NON_DETERMINISTIC_SUFFIX_RE.test(after)) continue;
    const before = clause.slice(Math.max(0, index - 32), index);
    const nonDetIdx = lastRegexMatchIndex(before, NON_DETERMINISTIC_COUNT_LABEL_RE);
    if (nonDetIdx !== -1) {
      const detIdx = Math.max(
        lastRegexMatchIndex(before, DETERMINISTIC_LOCAL_ALIAS_RE),
        lastRegexMatchIndex(before, DETERMINISTIC_GENERIC_ANCHOR_RE),
      );
      if (nonDetIdx > detIdx) continue;
    }
    const isPureCell = trimmedClause === match[0];
    const hasDeterministicSuffix = DETERMINISTIC_RATIO_SUFFIX_RE.test(after);
    const hasDeterministicPrefix =
      DETERMINISTIC_RATIO_PREFIX_RE.test(before) &&
      !NON_DETERMINISTIC_DATE_PREFIX_RE.test(before) &&
      !/^\s*\)\s*:/u.test(after) &&
      /^\s*(?:[,;.)]|$)/u.test(after);
    if (!isPureCell && !hasDeterministicSuffix && !hasDeterministicPrefix) continue;
    cited.push({ ok: Number(match[1]), total: Number(match[2]) });
  }
  return cited;
}

function validatePrDescriptionDeterministicCounts(evaluatedChecks) {
  const prDescRel = 'artifacts/pr-description.md';
  if (!fileExists(prDescRel)) return;
  const prDesc = readText(prDescRel);
  if (!prDesc?.trim()) return;

  const rawReceipts = evaluatedChecks.some(
    (entry) => typeof entry.logPath === 'string' && entry.logPath,
  )
    ? evaluatedChecks.filter((entry) => typeof entry.logPath === 'string' && entry.logPath)
    : collectFallbackDeterministicReceipts();
  const authoritativeRawReceipts = selectAuthoritativeReceipts(rawReceipts);
  const parsedReceipts = [];
  for (const receipt of rawReceipts) {
    if (!receipt.logPath.startsWith('artifacts/deterministic-checks/')) continue;
    if (!fileExists(receipt.logPath)) continue;
    const logText = readText(receipt.logPath);
    if (!logText) continue;
    const actual = extractDeterministicLogCount(logText);
    if (actual) parsedReceipts.push({ receipt, actual });
  }
  if (parsedReceipts.length === 0) return;

  const authoritativeParsedReceipts = selectAuthoritativeReceipts(parsedReceipts);
  const basenameCounts = new Map();
  for (const { receipt } of parsedReceipts) {
    const base = path.posix.basename(receipt.logPath).toLowerCase();
    basenameCounts.set(base, (basenameCounts.get(base) ?? 0) + 1);
  }

  const lines = prDesc.split(/\r?\n/u);
  const seenIssues = new Set();
  let inFence = false;
  let inDeterministicSection = false;
  for (const line of lines) {
    if (/^\s*(?:```|~~~)/u.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^#{1,6}\s+/u.test(line)) {
      inDeterministicSection = DETERMINISTIC_SECTION_HEADING_RE.test(line);
      continue;
    }

    const exactLogTargets = parsedReceipts.filter(({ receipt }) =>
      receiptExactLogMatch(line, receipt, basenameCounts),
    );
    const specificTargets =
      exactLogTargets.length > 0
        ? exactLogTargets
        : authoritativeParsedReceipts.filter(({ receipt }) => receiptSpecificMatch(line, receipt));
    const matchesAnyRawReceipt =
      exactLogTargets.length > 0 ||
      authoritativeRawReceipts.some((receipt) => receiptSpecificMatch(line, receipt));
    const genericTargets =
      specificTargets.length === 0 && !matchesAnyRawReceipt
        ? authoritativeParsedReceipts.filter(
            () =>
              receiptGenericMatch(line, authoritativeRawReceipts) ||
              (inDeterministicSection &&
                authoritativeRawReceipts.length === 1 &&
                !NON_DETERMINISTIC_COUNT_LABEL_RE.test(line)),
          )
        : [];
    const targets = specificTargets.length > 0 ? specificTargets : genericTargets;
    if (targets.length === 0) continue;

    const isTableRow = /^\s*\|.*\|\s*$/u.test(line);
    for (const { receipt, actual } of targets) {
      let clauses;
      if (isTableRow) {
        clauses = line
          .split('|')
          .slice(1, -1)
          .filter(
            (cell) =>
              !NON_DETERMINISTIC_COUNT_LABEL_RE.test(cell) ||
              receiptSpecificMatch(cell, receipt) ||
              DETERMINISTIC_GENERIC_ANCHOR_RE.test(cell),
          );
      } else {
        const segments = line.split(/[;,]+/u);
        const anchoredSegments = segments.filter(
          (segment) =>
            receiptExactLogMatch(segment, receipt, basenameCounts) ||
            receiptSpecificMatch(segment, receipt) ||
            receiptGenericMatch(segment, authoritativeRawReceipts),
        );
        const anchoredWithCounts = anchoredSegments.filter(
          (segment) => extractCitedCountsFromClause(segment).length > 0,
        );
        clauses = anchoredWithCounts.length > 0 ? anchoredWithCounts : segments;
      }
      for (const clause of clauses) {
        for (const cited of extractCitedCountsFromClause(clause)) {
          if (cited.ok !== actual.ok || cited.total !== actual.total) {
            const label = receipt.reference || receipt.command || 'deterministic-check';
            const message = `${prDescRel} cites ${cited.ok}/${cited.total} for ${label}, but ${receipt.logPath} recorded ${actual.ok}/${actual.total}`;
            if (!seenIssues.has(message)) {
              seenIssues.add(message);
              issues.push(message);
            }
          }
        }
      }
    }
  }
}

function parseManifest() {
  const relPath = publicationArtifactPath('artifacts/evidence-manifest.json');
  if (!fileExists(relPath)) return null;
  const text = readText(relPath) ?? '';
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    issues.push(`evidence-manifest.json: invalid JSON: ${error.message}`);
    return null;
  }
  const result = evidenceManifestArtifacts(manifest, path.posix.dirname(relPath), fileExists);
  issues.push(...result.issues);
  if (!result.refs) return null;
  return { manifest, refs: result.refs };
}

/** Direct guard evaluation for fast unit testing without per-case Node startup overhead. */
export function evaluateArtifactContractGuards(targetTaskDir, options = {}) {
  const prevTaskDir = taskDir;
  const prevIssues = issues;
  taskDir = targetTaskDir;
  issues = [];
  try {
    validateEvidenceProvenanceFreshness(options.headSha);
    validatePrDescriptionDeterministicCounts(options.evaluatedChecks ?? []);
    return [...issues];
  } finally {
    taskDir = prevTaskDir;
    issues = prevIssues;
  }
}

let terminalContract;
if (isMain) {
  if (contractPath && terminalCommand && existsSync(contractPath)) {
    try {
      const baseBytes = readFileSync(contractPath, 'utf8');
      terminalContract = require('./acceptance-contract.cjs').effectiveAcceptanceContract(
        taskDir,
        JSON.parse(baseBytes),
        baseBytes,
      );
    } catch (error) {
      issues.push(`${contractPath}: invalid worker terminal contract JSON (${error.message})`);
    }
  }
  const isReviewTerminal = terminalContract?.flowType === 'review';
  const proofMeasurement = isProofMeasurementContract(terminalContract);
  const hasRecipe = fileExists('artifacts/recipe.json');
  // Reviewers report ISSUES on worker proof; pr-complete only validates a fresh task-local recipe run.
  if (!proofMeasurement && shouldEnforceRecipeContract(terminalContract, taskDir)) {
    const hasRecipeDecision = fileExists('artifacts/recipe-decision.json');
    const recipeDecisionText = readText('artifacts/recipe-decision.json');
    if (hasRecipeDecision) {
      try {
        const decision = JSON.parse(recipeDecisionText);
        if (!isRecord(decision)) {
          issues.push('artifacts/recipe-decision.json: expected object');
        } else {
          if (decision.version !== 1) {
            issues.push('artifacts/recipe-decision.json.version: expected 1');
          }
          if (typeof decision.required !== 'boolean') {
            issues.push('artifacts/recipe-decision.json.required: expected boolean');
          }
          if (typeof decision.reason !== 'string' || !decision.reason.trim()) {
            issues.push('artifacts/recipe-decision.json.reason: expected non-empty string');
          }
          if (!isNonEmptyStringArray(decision.actionsChecked)) {
            issues.push(
              'artifacts/recipe-decision.json.actionsChecked: expected non-empty string array',
            );
          }
          if (!isNonEmptyStringArray(decision.claims)) {
            issues.push('artifacts/recipe-decision.json.claims: expected non-empty string array');
          }
          if (
            decision.recipePath !== undefined &&
            decision.recipePath !== 'artifacts/recipe.json'
          ) {
            issues.push(
              'artifacts/recipe-decision.json.recipePath: expected artifacts/recipe.json when set',
            );
          }
          if (decision.required === true && !hasRecipe) {
            issues.push(
              'artifacts/recipe-decision.json requires a recipe but artifacts/recipe.json is missing',
            );
          }
          if (decision.required === false && hasRecipe) {
            issues.push(
              'artifacts/recipe-decision.json says recipe is not required but artifacts/recipe.json exists',
            );
          }
          if (decision.required === true && decision.recipePath !== 'artifacts/recipe.json') {
            issues.push(
              'artifacts/recipe-decision.json.recipePath: required recipes must declare artifacts/recipe.json',
            );
          }
        }
      } catch (error) {
        issues.push(`artifacts/recipe-decision.json: invalid JSON (${error.message})`);
      }
    }
    validateRecipeDocumentArtifact();
    if (terminalCommand !== 'blocked' && terminalCommand !== 'no-change') {
      validateEvidenceProvenanceFreshness();
    }
    if (
      hasRecipe &&
      flags.has('--require-recipe-quality-if-recipe') &&
      !fileExists('artifacts/recipe-quality.json')
    ) {
      issues.push('recipe.json exists but artifacts/recipe-quality.json is missing');
    }
    if (
      hasRecipe &&
      flags.has('--require-recipe-coverage-if-recipe') &&
      !fileExists('artifacts/recipe-coverage.md')
    ) {
      issues.push('recipe.json exists but artifacts/recipe-coverage.md is missing');
    }
    validateRecipeQualityArtifact();

    const parsed = parseManifest();
    const coverage = readText('artifacts/recipe-coverage.md');
    if (coverage && /\|\s*(visual|mixed)\s*\|/i.test(coverage)) {
      const refCount = parsed?.refs?.size ?? 0;
      if (refCount === 0)
        issues.push(
          'recipe-coverage.md declares visual/mixed proof but evidence-manifest has no media references',
        );
    }
  }

  // A registered child unit is part of its parent's proof: the signal being completed
  // cannot report success while one of its own children is still running or blocked.
  // Another checklist's child (a parallel reviewer's) is that checklist's proof. Keyed on
  // the signal the caller completes: the manifest may point at a reviewer meanwhile.
  if (
    fileExists(SUBTASK_INDEX_REL) &&
    !proofMeasurement &&
    !(isReviewTerminal && isProofMeasurementTask(taskDir))
  ) {
    for (const { unit, status } of openSubtaskUnits(
      taskDir,
      completingParentSignal(proofChecklist, proofSignal),
    )) {
      issues.push(
        `${unit.checklist}: subtask ${unit.id} is not settled (status ${status ?? 'no signal'}) — ` +
          `finish it with ./mark sub ${unit.id} complete`,
      );
    }
  }

  // The acceptance ledger is the run's proof record (ADR-060): every criterion task
  // init registered in inputs/handoff.json needs a verdict, and `weak` / `missing`
  // fails unless the flow's terminal contract waives it.
  if (
    !proofMeasurement &&
    (flags.has('--require-acceptance-status') ||
      (terminalCommand === 'complete' && !isReviewTerminal))
  ) {
    const owningFlow =
      readJsonArtifact('inputs/handoff.json', 'handoff')?.flow ?? terminalContract?.flowType;
    let deferClaimVerdicts = false;
    const ledger = readAcceptanceLedger(taskDir);
    // ADR-062 Amendment 18: only the run's publication code review checks a `review` claim.
    if (
      terminalCommand === 'complete' &&
      owningFlow !== 'pr-complete' &&
      terminalContract?.publicationReview !== true
    ) {
      for (const row of Array.isArray(ledger?.criteria) ? ledger.criteria : []) {
        if (
          row?.proofMode === 'review' &&
          !terminalContract?.inheritedAcceptanceCriteria?.includes(row.id)
        )
          issues.push(
            `${row.id} uses proof mode review, but this run has no code review to check it. Prove it with state, visual or mixed.`,
          );
      }
    }
    if (
      terminalCommand === 'complete' &&
      owningFlow !== 'pr-complete' &&
      terminalContract?.claimReviewGate === true &&
      ledger?.schemaVersion === 2
    ) {
      const { pendingClaimReviewIssues } = await import('./claim-review-gate.mjs');
      const integrityIssues = await pendingClaimReviewIssues(taskDir, ledger);
      issues.push(...integrityIssues);
      deferClaimVerdicts = integrityIssues.length === 0;
    }
    for (const issue of acceptanceContractIssues(taskDir, {
      allowWeak: terminalContract?.acceptance?.allowWeak === true,
      requireFresh: terminalContract?.acceptance?.requireFresh === true,
      deferClaimVerdicts,
    })) {
      issues.push(issue);
    }
  }

  if (flags.has('--require-learnings')) {
    const learnings = readText('artifacts/learnings.md');
    if (!learnings?.trim()) {
      issues.push('artifacts/learnings.md: required non-empty learnings artifact');
    }
  }

  if (contractPath && terminalCommand && !existsSync(contractPath)) {
    issues.push(`${contractPath}: explicit worker terminal contract missing`);
  } else if (terminalContract && terminalCommand) {
    const expanded = expandedArtifactsForCommand(terminalContract, terminalCommand, fileExists);
    for (const artifactPath of expanded.artifacts) {
      if (flags.has('--skip-learnings') && artifactPath === 'artifacts/learnings.md') continue;
      if (artifactPath.endsWith('.md') && !readText(artifactPath)?.trim()) {
        issues.push(`${artifactPath}: required non-empty artifact (worker terminal contract)`);
      }
      if (!fileExists(artifactPath)) {
        issues.push(`${artifactPath}: required artifact missing (worker terminal contract)`);
      }
    }
    if (
      expanded.requireRecipeQuality &&
      hasRecipe &&
      !fileExists('artifacts/recipe-quality.json')
    ) {
      issues.push('recipe.json exists but artifacts/recipe-quality.json is missing');
    }
    if (
      expanded.requireRecipeCoverage &&
      hasRecipe &&
      !fileExists('artifacts/recipe-coverage.md')
    ) {
      issues.push('recipe.json exists but artifacts/recipe-coverage.md is missing');
    }
  }

  // A checked proof step must have the evidence it declared, written no later than
  // the claim (proof-artifacts.cjs). A step that declares nothing is not inspected
  // here, so a checklist without the marker reaches completion exactly as before.
  if (terminalCommand !== 'blocked' && !proofMeasurement) {
    try {
      // Only the checklist that is completing: a reviewer finishing REVIEW.md
      // answers for its own declarations, never for the worker's CHECKLIST.md,
      // whose unproven steps are what the reviewer is reporting on. The caller's
      // own selection wins over the manifest, which it may not have written.
      const checklist = proofChecklist ?? resolveChecklistTarget(taskDir).checklist;
      for (const { issue, recoverable } of proofArtifacts.findings(
        taskDir,
        checklist,
        terminalContract,
        proofSignal,
      )) {
        issues.push(issue);
        if (recoverable) recoverableIssues.add(issue);
      }
      // Steps are claimed in order, and only a step the template declared optional
      // may be skipped. A checklist edited around the mark engine shows up here.
      issues.push(...checklistOrder.issues(taskDir, checklist, terminalContract, proofSignal));
    } catch (error) {
      issues.push(`Proof declarations cannot be validated: ${error.message}`);
    }
  }

  const deterministicResults = [];
  if (terminalCommand !== 'blocked') {
    const checklists = new Set(
      (terminalContract?.deterministicChecks ?? []).map((step) => step.checklist),
    );
    if (checklists.size === 0) checklists.add(undefined);
    for (const checklist of checklists) {
      try {
        const result = deterministicChecks.evaluate(taskDir, checklist, {
          noChange: terminalCommand === 'no-change',
        });
        if (!proofMeasurement) issues.push(...result.issues);
        deterministicResults.push(...result.checks);
      } catch (error) {
        issues.push(`Deterministic checks cannot be validated: ${error.message}`);
      }
    }
  }

  if (terminalCommand !== 'blocked' && !isReviewTerminal && !proofMeasurement) {
    validatePrDescriptionDeterministicCounts(deterministicResults);
  }

  // Learnings v1 issues warn and never fail: a finished run is never refused on format.
  {
    const { learningsWarningText, learningsWarnings } = await import('./learnings-check.mjs');
    process.stderr.write(learningsWarningText(learningsWarnings(taskDir)));
  }

  if (issues.length > 0) {
    console.error('TASK_ARTIFACT_CONTRACT_FAIL');
    for (const issue of issues) console.error(`- ${issue}`);
    if (issues.every((issue) => recoverableIssues.has(issue)))
      console.log(proofArtifacts.RECOVERABLE_REFUSAL);
    process.exit(1);
  }
  console.log('TASK_ARTIFACT_CONTRACT_PASS');
  if (deterministicResults.length > 0) {
    console.log(`${deterministicChecks.outputPrefix}${JSON.stringify(deterministicResults)}`);
  }
}
