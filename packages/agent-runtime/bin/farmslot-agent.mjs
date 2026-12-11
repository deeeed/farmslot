#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

function usage(exitCode = 0) {
  const text = [
    'Usage: farmslot-agent <command> [options]',
    '',
    'Commands:',
    '  mark <task-md> <signal-json> <args...>',
    '  mark <task-dir> sub <start <id> --step N --from src | <id> <rows> | <id> complete [--rows <rows>] | <id> blocked | <id> status>',
    '  artifact-check <task-dir> [args...]',
    '  ac <list | render> [--task-dir path]',
    '  task init <task-dir> --flow f --platform p --template id --title t [--run-mode m] [options]',
    '  recipe-quality build [--input input.json] [--output artifacts/recipe-quality.json]',
    '  recipe-quality feedback --task <task-dir> [--json] (Farm advisory; does not execute proof)',
    '    (flags override top-level input fields; training fields are merged)',
    '  contract resolve --flow <flow> [--project-config path] [--mode mode]',
    '  execution-template <list|materialize|lint|new> [options]',
  ].join('\n');
  (exitCode === 0 ? console.log : console.error)(text);
  process.exit(exitCode);
}

function runNode(script, args, env = process.env) {
  const result = spawnSync(process.execPath, [script, ...args], { stdio: 'inherit', env });
  process.exit(result.status ?? 1);
}

function readJsonFile(filePath) {
  return JSON.parse(readFileSync(path.resolve(filePath), 'utf8'));
}

function readJsonInput(inputPath) {
  if (!inputPath || inputPath === '-') {
    return JSON.parse(readFileSync(0, 'utf8'));
  }
  return readJsonFile(inputPath);
}

function parseBooleanFlag(name, value) {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  throw new Error(`${name} must be true or false`);
}

function isNodeModuleNotFoundError(error) {
  return Boolean(error && typeof error === 'object' && error.code === 'ERR_MODULE_NOT_FOUND');
}

function pushFlagValue(target, key, value) {
  const current = target[key];
  if (current == null) target[key] = [value];
  else current.push(value);
}

const RECIPE_QUALITY_INPUT_KEYS = new Set([
  'shape',
  'verdict',
  'reasons',
  'compact',
  'betterVersionGuidance',
  'better_version_guidance',
  'dimensions',
  'structuralFindings',
  'structural_findings',
  'contextualFindings',
  'contextual_findings',
  'suggestedRecipeDelta',
  'suggested_recipe_delta',
  'trainingFields',
  'training_fields',
  'producer',
  'fallbackUsed',
  'fallback_used',
  'fallbackSource',
  'fallback_source',
  'legacyTask',
  'legacy_task',
  'artifactRequired',
  'artifact_required',
  'sourceSignals',
  'source_signals',
  'meta',
  'extra',
]);

const RECIPE_QUALITY_COMPACT_KEYS = new Set(['verdict', 'reasons', 'better_version_guidance']);

const RECIPE_QUALITY_META_KEYS = new Set([
  'producer',
  'fallback_used',
  'fallback_source',
  'legacy_task',
  'artifact_required',
  'source_signals',
]);

function unknownKeys(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.keys(value).filter((key) => !allowed.has(key));
}

function validateRecipeQualityCompact(input) {
  const compact = input.compact;
  if (compact == null) return;
  if (typeof compact !== 'object' || Array.isArray(compact)) {
    throw new Error('recipe-quality input compact must be a JSON object when provided');
  }
  const unknown = unknownKeys(compact, RECIPE_QUALITY_COMPACT_KEYS);
  if (unknown.length > 0) {
    throw new Error(`recipe-quality input compact contains unknown key(s): ${unknown.join(', ')}`);
  }
  if (compact.verdict != null) {
    throw new Error('recipe-quality input compact.verdict is output-only; use top-level verdict');
  }
}

function validateRecipeQualityMeta(input) {
  const meta = input.meta;
  if (meta == null) return;
  if (typeof meta !== 'object' || Array.isArray(meta)) {
    throw new Error('recipe-quality input meta must be a JSON object when provided');
  }
  const unknown = unknownKeys(meta, RECIPE_QUALITY_META_KEYS);
  if (unknown.length > 0) {
    throw new Error(`recipe-quality input meta contains unknown key(s): ${unknown.join(', ')}`);
  }
}

function validateRecipeQualityInputKeys(input) {
  const unknown = Object.keys(input).filter((key) => !RECIPE_QUALITY_INPUT_KEYS.has(key));
  if (unknown.length > 0) {
    throw new Error(`recipe-quality input contains unknown key(s): ${unknown.join(', ')}`);
  }
}

function valuesEqual(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function rejectConflict(leftLabel, left, rightLabel, right) {
  if (left !== undefined && right !== undefined && !valuesEqual(left, right)) {
    throw new Error(`recipe-quality input ${leftLabel} conflicts with ${rightLabel}`);
  }
}

function validateRecipeQualityInputConflicts(input) {
  rejectConflict(
    'betterVersionGuidance',
    input.betterVersionGuidance,
    'better_version_guidance',
    input.better_version_guidance,
  );
  rejectConflict(
    'structuralFindings',
    input.structuralFindings,
    'structural_findings',
    input.structural_findings,
  );
  rejectConflict(
    'contextualFindings',
    input.contextualFindings,
    'contextual_findings',
    input.contextual_findings,
  );
  rejectConflict(
    'suggestedRecipeDelta',
    input.suggestedRecipeDelta,
    'suggested_recipe_delta',
    input.suggested_recipe_delta,
  );
  rejectConflict('trainingFields', input.trainingFields, 'training_fields', input.training_fields);
  rejectConflict('fallbackUsed', input.fallbackUsed, 'fallback_used', input.fallback_used);
  rejectConflict('fallbackSource', input.fallbackSource, 'fallback_source', input.fallback_source);
  rejectConflict('legacyTask', input.legacyTask, 'legacy_task', input.legacy_task);
  rejectConflict(
    'artifactRequired',
    input.artifactRequired,
    'artifact_required',
    input.artifact_required,
  );
  rejectConflict('sourceSignals', input.sourceSignals, 'source_signals', input.source_signals);
  rejectConflict('reasons', input.reasons, 'compact.reasons', input.compact?.reasons);
  rejectConflict(
    'betterVersionGuidance',
    input.betterVersionGuidance ?? input.better_version_guidance,
    'compact.better_version_guidance',
    input.compact?.better_version_guidance,
  );
  rejectConflict('producer', input.producer, 'meta.producer', input.meta?.producer);
  rejectConflict(
    'fallbackUsed',
    input.fallbackUsed ?? input.fallback_used,
    'meta.fallback_used',
    input.meta?.fallback_used,
  );
  rejectConflict(
    'fallbackSource',
    input.fallbackSource ?? input.fallback_source,
    'meta.fallback_source',
    input.meta?.fallback_source,
  );
  rejectConflict(
    'legacyTask',
    input.legacyTask ?? input.legacy_task,
    'meta.legacy_task',
    input.meta?.legacy_task,
  );
  rejectConflict(
    'artifactRequired',
    input.artifactRequired ?? input.artifact_required,
    'meta.artifact_required',
    input.meta?.artifact_required,
  );
  rejectConflict(
    'sourceSignals',
    input.sourceSignals ?? input.source_signals,
    'meta.source_signals',
    input.meta?.source_signals,
  );
}

function optionalObject(name, value) {
  if (value == null) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  throw new Error(`${name} must be a JSON object when provided`);
}

function mergeRecipeQualityInputs(fileInput, flagInput) {
  return {
    ...fileInput,
    ...flagInput,
    trainingFields: {
      ...optionalObject('trainingFields', fileInput.trainingFields),
      ...optionalObject('trainingFields', flagInput.trainingFields),
    },
  };
}

function parseRecipeQualityBuildArgs(args) {
  const parsed = { input: null, output: null, flags: {} };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const next = (flag) => {
      const value = args[++i];
      if (value === undefined) throw new Error(`${flag} requires a value`);
      return value;
    };
    if (arg === '--input') parsed.input = next(arg);
    else if (arg.startsWith('--input=')) parsed.input = arg.slice('--input='.length);
    else if (arg === '--output') parsed.output = next(arg);
    else if (arg.startsWith('--output=')) parsed.output = arg.slice('--output='.length);
    else if (arg === '--verdict') parsed.flags.verdict = next(arg);
    else if (arg.startsWith('--verdict=')) parsed.flags.verdict = arg.slice('--verdict='.length);
    else if (arg === '--reason') pushFlagValue(parsed.flags, 'reasons', next(arg));
    else if (arg.startsWith('--reason='))
      pushFlagValue(parsed.flags, 'reasons', arg.slice('--reason='.length));
    else if (arg === '--guidance') pushFlagValue(parsed.flags, 'betterVersionGuidance', next(arg));
    else if (arg.startsWith('--guidance='))
      pushFlagValue(parsed.flags, 'betterVersionGuidance', arg.slice('--guidance='.length));
    else if (arg === '--delta') pushFlagValue(parsed.flags, 'suggestedRecipeDelta', next(arg));
    else if (arg.startsWith('--delta='))
      pushFlagValue(parsed.flags, 'suggestedRecipeDelta', arg.slice('--delta='.length));
    else if (arg === '--proof-mode')
      parsed.flags.trainingFields = { ...parsed.flags.trainingFields, proof_mode: next(arg) };
    else if (arg.startsWith('--proof-mode='))
      parsed.flags.trainingFields = {
        ...parsed.flags.trainingFields,
        proof_mode: arg.slice('--proof-mode='.length),
      };
    else if (arg === '--project')
      parsed.flags.trainingFields = { ...parsed.flags.trainingFields, project: next(arg) };
    else if (arg.startsWith('--project='))
      parsed.flags.trainingFields = {
        ...parsed.flags.trainingFields,
        project: arg.slice('--project='.length),
      };
    else if (arg === '--flow-type')
      parsed.flags.trainingFields = { ...parsed.flags.trainingFields, flow_type: next(arg) };
    else if (arg.startsWith('--flow-type='))
      parsed.flags.trainingFields = {
        ...parsed.flags.trainingFields,
        flow_type: arg.slice('--flow-type='.length),
      };
    else if (arg === '--claim-is-visual')
      parsed.flags.trainingFields = { ...parsed.flags.trainingFields, claim_is_visual: true };
    else if (arg.startsWith('--claim-is-visual='))
      parsed.flags.trainingFields = {
        ...parsed.flags.trainingFields,
        claim_is_visual: parseBooleanFlag(
          '--claim-is-visual',
          arg.slice('--claim-is-visual='.length),
        ),
      };
    else if (arg === '--producer') parsed.flags.producer = next(arg);
    else if (arg.startsWith('--producer=')) parsed.flags.producer = arg.slice('--producer='.length);
    else if (arg === '--artifact-required')
      parsed.flags.artifactRequired = parseBooleanFlag(arg, next(arg));
    else if (arg.startsWith('--artifact-required='))
      parsed.flags.artifactRequired = parseBooleanFlag(
        '--artifact-required',
        arg.slice('--artifact-required='.length),
      );
    else if (arg === '--legacy-task') parsed.flags.legacyTask = true;
    else if (arg.startsWith('--legacy-task='))
      parsed.flags.legacyTask = parseBooleanFlag(
        '--legacy-task',
        arg.slice('--legacy-task='.length),
      );
    else if (arg === '--source-signal') pushFlagValue(parsed.flags, 'sourceSignals', next(arg));
    else if (arg.startsWith('--source-signal='))
      pushFlagValue(parsed.flags, 'sourceSignals', arg.slice('--source-signal='.length));
    else throw new Error(`unknown option ${arg}`);
  }
  return parsed;
}

function normalizeRecipeQualityInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('recipe-quality input must be a JSON object');
  }
  validateRecipeQualityInputKeys(input);
  validateRecipeQualityCompact(input);
  validateRecipeQualityMeta(input);
  validateRecipeQualityInputConflicts(input);
  return {
    verdict: input.verdict,
    reasons: input.reasons ?? input.compact?.reasons,
    betterVersionGuidance:
      input.betterVersionGuidance ??
      input.better_version_guidance ??
      input.compact?.better_version_guidance,
    dimensions: input.dimensions,
    structuralFindings: input.structuralFindings ?? input.structural_findings,
    contextualFindings: input.contextualFindings ?? input.contextual_findings,
    suggestedRecipeDelta: input.suggestedRecipeDelta ?? input.suggested_recipe_delta,
    trainingFields: input.trainingFields ?? input.training_fields,
    producer: input.producer ?? input.meta?.producer,
    fallbackUsed: input.fallbackUsed ?? input.fallback_used ?? input.meta?.fallback_used,
    fallbackSource: input.fallbackSource ?? input.fallback_source ?? input.meta?.fallback_source,
    legacyTask: input.legacyTask ?? input.legacy_task ?? input.meta?.legacy_task,
    artifactRequired:
      input.artifactRequired ?? input.artifact_required ?? input.meta?.artifact_required,
    sourceSignals: input.sourceSignals ?? input.source_signals ?? input.meta?.source_signals,
    extra: input.extra,
    shape: input.shape,
  };
}

async function buildRecipeQuality(args) {
  const parsed = parseRecipeQualityBuildArgs(args);
  const fileInput = parsed.input ? normalizeRecipeQualityInput(readJsonInput(parsed.input)) : {};
  const input = mergeRecipeQualityInputs(fileInput, parsed.flags);
  let runtime;
  const distEntry = path.join(packageRoot, 'dist', 'index.js');
  try {
    runtime = await import(pathToFileURL(distEntry).href);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const missingDistEntry =
      isNodeModuleNotFoundError(error) &&
      (message.includes(`Cannot find module '${distEntry}'`) ||
        message.includes(`Cannot find module ${pathToFileURL(distEntry).href}`));
    if (missingDistEntry) {
      throw new Error(
        `farmslot-agent recipe-quality build requires the compiled package at ${distEntry}. Run yarn workspace @farmslot/agent-runtime build in source checkouts. Original error: ${message}`,
      );
    }
    throw error;
  }
  const artifact = runtime.buildRecipeQualityArtifact(input);
  const text = `${JSON.stringify(artifact, null, 2)}\n`;
  if (parsed.output) {
    const outputPath = path.resolve(parsed.output);
    mkdirSync(path.dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, text);
    console.log(`wrote ${outputPath}`);
  } else {
    process.stdout.write(text);
  }
}

function parseContractResolveArgs(args) {
  const parsed = { flow: null, mode: null, projectConfig: null };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--flow') parsed.flow = args[++i] || null;
    else if (arg.startsWith('--flow=')) parsed.flow = arg.slice('--flow='.length);
    else if (arg === '--mode') parsed.mode = args[++i] || null;
    else if (arg.startsWith('--mode=')) parsed.mode = arg.slice('--mode='.length);
    else if (arg === '--project-config') parsed.projectConfig = args[++i] || null;
    else if (arg.startsWith('--project-config='))
      parsed.projectConfig = arg.slice('--project-config='.length);
    else usage(2);
  }
  if (!parsed.flow) usage(2);
  return parsed;
}

function resolveContract(args) {
  const parsed = parseContractResolveArgs(args);
  const { resolveWorkerTerminalContract } = require('../scripts/worker-terminal-contract.cjs');
  const projectConfig = parsed.projectConfig
    ? (JSON.parse(readFileSync(path.resolve(parsed.projectConfig), 'utf8')).worker_terminal ?? null)
    : null;
  const contract = resolveWorkerTerminalContract(projectConfig, parsed.flow, {
    mode: parsed.mode,
  });
  console.log(JSON.stringify(contract, null, 2));
}

async function main() {
  const [command, subcommand, ...rest] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h') usage(0);

  if (command === 'mark') {
    runNode(
      path.join(packageRoot, 'scripts', 'mark-checklist-step.cjs'),
      [subcommand, ...rest].filter((arg) => arg !== undefined),
      require('../scripts/review-row-marks.cjs').markCallerEnv(),
    );
  } else if (command === 'ac') {
    runNode(
      path.join(packageRoot, 'scripts', 'acceptance-cli.cjs'),
      [subcommand, ...rest].filter((arg) => arg !== undefined),
    );
  } else if (command === 'artifact-check') {
    runNode(
      path.join(packageRoot, 'scripts', 'check-task-artifact-contract.mjs'),
      [subcommand, ...rest].filter((arg) => arg !== undefined),
    );
  } else if (command === 'task' && subcommand === 'init') {
    runNode(path.join(packageRoot, 'scripts', 'task-init-cli.mjs'), rest);
  } else if (command === 'contract' && subcommand === 'resolve') {
    resolveContract(rest);
  } else if (command === 'recipe-quality' && subcommand === 'feedback') {
    const taskIndex = rest.indexOf('--task');
    if (
      taskIndex < 0 ||
      !rest[taskIndex + 1] ||
      rest.some((arg, index) => index !== taskIndex && index !== taskIndex + 1 && arg !== '--json')
    )
      throw new Error('usage: farmslot-agent recipe-quality feedback --task <task-dir> [--json]');
    const runtime = await import(pathToFileURL(path.join(packageRoot, 'dist/index.js')).href);
    const protocol = await import('@farmslot/protocol');
    const { feedbackForTask } = require('./../scripts/recipe-shape-feedback.cjs');
    const feedback = feedbackForTask(path.resolve(rest[taskIndex + 1]), {
      buildArtifact: runtime.buildRecipeQualityArtifact,
      isArtifact: protocol.isRecipeQualityArtifact,
    });
    if (rest.includes('--json')) console.log(JSON.stringify(feedback, null, 2));
    else {
      console.log(
        `Recipe shape (${feedback.status}): short ${feedback.short}, composed ${feedback.composed ?? 'unavailable'}, parameterized ${feedback.parameterized}; ACs ${feedback.acCoverage.covered.length}/${feedback.acCoverage.expected.length}`,
      );
      for (const hint of feedback.hints) console.log(`- ${hint.message}`);
      console.log(
        'Advisory only; the catalog is self-consistent, not certified complete. Improve and rerun proof, or record the remaining limitation before completion.',
      );
    }
  } else if (command === 'recipe-quality' && subcommand === 'build') {
    await buildRecipeQuality(rest);
  } else if (command === 'execution-template') {
    runNode(
      path.join(packageRoot, 'scripts', 'execution-template-cli.mjs'),
      [subcommand, ...rest].filter((arg) => arg !== undefined),
    );
  } else {
    usage(2);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
