#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFile, spawnSync } = require('node:child_process');

const packageRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(packageRoot, '../..');
const checker = path.join(packageRoot, 'scripts', 'check-task-artifact-contract.mjs');
const syncedCheckers = [
  checker,
  path.join(repoRoot, 'scripts', 'quality', 'check-task-artifact-contract.mjs'),
  path.join(repoRoot, 'packages', 'skills', 'scripts', 'check-task-artifact-contract.mjs'),
];

function makeTaskDir(name) {
  const taskDir = mkdtempSync(path.join(tmpdir(), name));
  const artifactsDir = path.join(taskDir, 'artifacts');
  const runDir = path.join(artifactsDir, 'recipe-run');
  mkdirSync(runDir, { recursive: true });
  const recipe = {
    $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
    description: 'Finish the task proof.',
    workflow: {
      entry: 'done',
      nodes: { done: { action: 'end', status: 'pass' } },
    },
  };
  const canonical = JSON.stringify(recipe, (_key, value) => {
    if (!value || Array.isArray(value) || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
    );
  });
  const digest = `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
  writeFileSync(path.join(artifactsDir, 'recipe.json'), `${JSON.stringify(recipe)}\n`);
  writeFileSync(path.join(runDir, 'recipe.json'), `${JSON.stringify(recipe)}\n`);
  writeFileSync(
    path.join(runDir, 'recipe-resolution.json'),
    `${JSON.stringify({
      schema_version: 1,
      root: { ref: 'task', digest },
      dependencies: [],
      edges: [],
    })}\n`,
  );
  writeFileSync(
    path.join(runDir, 'artifact-manifest.json'),
    `${JSON.stringify({ version: 1, runStatus: 'pass', artifacts: [] })}\n`,
  );
  writeFileSync(
    path.join(runDir, 'summary.json'),
    `${JSON.stringify({
      status: 'pass',
      total: 1,
      passed: 1,
      failed: 0,
      cause_counts: { subject: 0, harness: 0, environment: 0, unknown: 0 },
    })}\n`,
  );
  writeFileSync(path.join(runDir, 'trace.json'), '[{"nodeId":"done","action":"end","ok":true}]\n');
  writeFileSync(path.join(artifactsDir, 'recipe-coverage.md'), '1/1 passed\n');
  return taskDir;
}

// Fresh-attempt selection must not fall back to an obsolete fixed package.
const selectionStarted = performance.now();
const selectedTask = makeTaskDir('farmslot-agent-selected-attempt-');
const selectedRoot = path.join(selectedTask, 'artifacts', 'recipe-runs', 'current');
try {
  const manifestContract = path.join(selectedTask, 'manifest-contract.json');
  writeFileSync(
    manifestContract,
    JSON.stringify({
      schemaVersion: 1,
      flowType: 'dev',
      recordedEvidenceContractVersion: 1,
      commands: { complete: { artifacts: ['artifacts/evidence-manifest.json'] } },
    }),
  );
  writeFileSync(
    path.join(selectedTask, 'artifacts/evidence-manifest.json'),
    JSON.stringify({ version: 1, summary: 'State-only proof from an explicit output directory.' }),
  );
  const missingSelection = spawnSync(
    process.execPath,
    [checker, selectedTask, '--contract', manifestContract, '--terminal', 'complete'],
    { encoding: 'utf8' },
  );
  assert.equal(missingSelection.status, 1, 'contract 1 must not complete on the legacy package');
  assert.match(missingSelection.stderr, /latest-valid-recipe-run.json.*RECIPE_TASK_DIR/s);
  const legacyContract = JSON.parse(readFileSync(manifestContract, 'utf8'));
  legacyContract.recordedEvidenceContractVersion = 0;
  writeFileSync(manifestContract, JSON.stringify(legacyContract));
  const legacySelection = spawnSync(
    process.execPath,
    [checker, selectedTask, '--contract', manifestContract, '--terminal', 'complete'],
    { encoding: 'utf8' },
  );
  assert.equal(legacySelection.status, 0, legacySelection.stderr);
  legacyContract.recordedEvidenceContractVersion = 1;
  writeFileSync(manifestContract, JSON.stringify(legacyContract));
  // Contract 1 does not invent a recipe requirement for backend-only tasks.
  renameSync(
    path.join(selectedTask, 'artifacts/recipe.json'),
    path.join(selectedTask, 'artifacts/recipe.saved.json'),
  );
  const withoutRecipe = spawnSync(
    process.execPath,
    [checker, selectedTask, '--contract', manifestContract, '--terminal', 'complete'],
    { encoding: 'utf8' },
  );
  assert.equal(withoutRecipe.status, 0, withoutRecipe.stderr);
  renameSync(
    path.join(selectedTask, 'artifacts/recipe.saved.json'),
    path.join(selectedTask, 'artifacts/recipe.json'),
  );
  mkdirSync(path.dirname(selectedRoot), { recursive: true });
  renameSync(path.join(selectedTask, 'artifacts', 'recipe-run'), selectedRoot);
  const { recordRecipeAttemptSelection } = require('../scripts/retained-recipe-attempt.cjs');
  assert.equal(recordRecipeAttemptSelection(selectedTask, selectedRoot), true);
  const selectedPointerPath = path.join(selectedTask, 'artifacts', 'latest-valid-recipe-run.json');
  const selectedPointer = readFileSync(selectedPointerPath);
  writeFileSync(path.join(selectedRoot, 'proof.png'), 'selected captured image');
  writeFileSync(
    path.join(selectedRoot, 'evidence-manifest.json'),
    JSON.stringify({
      version: 1,
      standalone: [{ label: 'Selected proof', file: 'proof.png' }],
    }),
  );
  writeFileSync(
    path.join(selectedTask, 'artifacts/evidence-manifest.json'),
    '{invalid old manifest',
  );
  let selectedResult = spawnSync(
    process.execPath,
    [checker, selectedTask, '--contract', manifestContract, '--terminal', 'complete'],
    { encoding: 'utf8' },
  );
  assert.equal(selectedResult.status, 0, selectedResult.stderr);
  // The same old completed task keeps its declaration only under explicit contract 0.
  const attemptManifest = readFileSync(path.join(selectedRoot, 'evidence-manifest.json'));
  rmSync(path.join(selectedRoot, 'evidence-manifest.json'));
  writeFileSync(
    path.join(selectedTask, 'artifacts/evidence-manifest.json'),
    JSON.stringify({ version: 1, standalone: [] }),
  );
  const contract = JSON.parse(readFileSync(manifestContract, 'utf8'));
  contract.recordedEvidenceContractVersion = 0;
  writeFileSync(manifestContract, JSON.stringify(contract));
  selectedResult = spawnSync(
    process.execPath,
    [checker, selectedTask, '--contract', manifestContract, '--terminal', 'complete'],
    { encoding: 'utf8' },
  );
  assert.equal(selectedResult.status, 0, selectedResult.stderr);
  contract.recordedEvidenceContractVersion = 1;
  writeFileSync(manifestContract, JSON.stringify(contract));
  selectedResult = spawnSync(
    process.execPath,
    [checker, selectedTask, '--contract', manifestContract, '--terminal', 'complete'],
    { encoding: 'utf8' },
  );
  assert.equal(selectedResult.status, 1);
  assert.match(selectedResult.stderr, /evidence-manifest.json/);
  writeFileSync(path.join(selectedRoot, 'evidence-manifest.json'), attemptManifest);
  // QA placement is owned by its finalized case map, even with no managed pointer.
  const nested = path.join(selectedTask, 'artifacts/recipe-run/smoke-1');
  mkdirSync(path.dirname(nested), { recursive: true });
  renameSync(selectedRoot, nested);
  rmSync(selectedPointerPath);
  writeFileSync(
    path.join(selectedTask, 'artifacts/qa-result.json'),
    JSON.stringify({
      version: 1,
      packages: {
        smoke: 'recipe-run/smoke-1',
        conformance: 'conformance/attempt2/conformance/live/example',
      },
      smoke: { caseId: 'smoke', proofTarget: 'AC-1' },
    }),
  );
  writeFileSync(
    path.join(selectedTask, 'artifacts/evidence-manifest.json'),
    JSON.stringify({ version: 1, standalone: [] }),
  );
  selectedResult = spawnSync(
    process.execPath,
    [checker, selectedTask, '--contract', manifestContract, '--terminal', 'complete'],
    { encoding: 'utf8' },
  );
  assert.equal(selectedResult.status, 0, selectedResult.stderr);
  renameSync(nested, selectedRoot);
  writeFileSync(selectedPointerPath, selectedPointer);
  rmSync(path.join(selectedTask, 'artifacts/qa-result.json'));
  writeFileSync(path.join(selectedRoot, 'summary.json'), '{"status":"fail"}');
  assert.equal(recordRecipeAttemptSelection(selectedTask, selectedRoot), false);
  assert.deepEqual(readFileSync(selectedPointerPath), selectedPointer);
  writeFileSync(
    selectedPointerPath,
    JSON.stringify({ version: 1, relativeArtifactRoot: '../outside' }),
  );
  selectedResult = spawnSync(process.execPath, [checker, selectedTask], { encoding: 'utf8' });
  assert.equal(selectedResult.status, 1);
  assert.match(selectedResult.stderr, /Invalid retained recipe attempt selection/);
  console.log(
    `retained-attempt selection cases: ${(performance.now() - selectionStarted).toFixed(1)} ms`,
  );
} finally {
  rmSync(selectedTask, { recursive: true, force: true });
}

let taskDir = makeTaskDir('farmslot-agent-artifact-invalid-');
writeFileSync(
  path.join(taskDir, 'artifacts', 'recipe-quality.json'),
  '{"version":1,"verdict":"pass","compact":{"verdict":"PASS"}}',
);
let result = spawnSync(process.execPath, [checker, taskDir, '--require-recipe-quality-if-recipe'], {
  encoding: 'utf8',
});
assert.equal(result.status, 1);
assert.match(result.stderr, /recipe-quality\.json: does not match RecipeQualityArtifact contract/);

taskDir = makeTaskDir('farmslot-agent-artifact-valid-');
writeFileSync(
  path.join(taskDir, 'artifacts', 'recipe-quality.json'),
  JSON.stringify({
    version: 1,
    verdict: 'pass',
    compact: {
      verdict: 'PASS',
      reasons: ['Recipe is covered.'],
      better_version_guidance: [],
    },
    dimensions: {},
    structural_findings: [],
    contextual_findings: [],
    suggested_recipe_delta: [],
    training_fields: { flow_type: 'fix-bug', proof_mode: 'mixed' },
    meta: {
      producer: 'worker',
      fallback_used: false,
      legacy_task: false,
      artifact_required: true,
      source_signals: ['recipe-quality.json'],
    },
  }),
);
result = spawnSync(process.execPath, [checker, taskDir, '--require-recipe-quality-if-recipe'], {
  encoding: 'utf8',
});
assert.equal(result.status, 0, result.stderr);
const validRecipeQualityTaskDir = taskDir;

taskDir = makeTaskDir('farmslot-agent-artifact-empty-recipe-quality-');
writeFileSync(path.join(taskDir, 'artifacts', 'recipe-quality.json'), '');
result = spawnSync(process.execPath, [checker, taskDir, '--require-recipe-quality-if-recipe'], {
  encoding: 'utf8',
});
assert.equal(result.status, 1);
assert.match(result.stderr, /recipe-quality\.json: invalid JSON/);

taskDir = makeTaskDir('farmslot-agent-artifact-empty-recipe-');
writeFileSync(path.join(taskDir, 'artifacts', 'recipe.json'), '');
result = spawnSync(process.execPath, [checker, taskDir], { encoding: 'utf8' });
assert.equal(result.status, 1);
assert.match(result.stderr, /recipe\.json: invalid JSON/);

// A WebP still is evidence media like a PNG one, so a missing one is caught.
taskDir = makeTaskDir('farmslot-agent-artifact-webp-still-');
writeFileSync(
  path.join(taskDir, 'artifacts', 'evidence-manifest.json'),
  JSON.stringify({
    version: 1,
    standalone: [{ label: 'Recorded still', file: 'recipe-run/stills/recorded-1.webp' }],
  }),
);
result = spawnSync(process.execPath, [checker, taskDir], { encoding: 'utf8' });
assert.equal(result.status, 1);
assert.match(
  result.stderr,
  /references missing artifact: artifacts\/recipe-run\/stills\/recorded-1\.webp/,
);
mkdirSync(path.join(taskDir, 'artifacts', 'recipe-run', 'stills'));
writeFileSync(path.join(taskDir, 'artifacts', 'recipe-run', 'stills', 'recorded-1.webp'), 'webp');
result = spawnSync(process.execPath, [checker, taskDir], { encoding: 'utf8' });
assert.equal(result.status, 0, result.stderr);

taskDir = makeTaskDir('farmslot-agent-artifact-empty-evidence-manifest-');
writeFileSync(path.join(taskDir, 'artifacts', 'evidence-manifest.json'), '');
result = spawnSync(process.execPath, [checker, taskDir], { encoding: 'utf8' });
assert.equal(result.status, 1);
assert.match(result.stderr, /evidence-manifest\.json: invalid JSON/);

result = spawnSync(
  process.execPath,
  [checker, validRecipeQualityTaskDir, '--require-recipe-quality-if-recipe'],
  {
    encoding: 'utf8',
    env: { ...process.env, FARMSLOT_TEST_DISABLE_RECIPE_PROTOCOL: '1' },
  },
);
assert.equal(result.status, 1);
assert.match(result.stderr, /requires built @farmslot\/protocol/);

taskDir = makeTaskDir('farmslot-agent-artifact-symlink-');
const outsideDir = mkdtempSync(path.join(tmpdir(), 'farmslot-agent-artifact-outside-'));
const childRecipe = {
  $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
  description: 'Finish the child proof.',
  workflow: {
    entry: 'done',
    nodes: { done: { action: 'end', status: 'pass' } },
  },
};
const childCanonical = JSON.stringify(childRecipe, (_key, value) => {
  if (!value || Array.isArray(value) || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  );
});
const childDigest = `sha256:${createHash('sha256').update(childCanonical).digest('hex')}`;
const outsideChild = path.join(outsideDir, 'child.recipe.json');
writeFileSync(outsideChild, `${JSON.stringify(childRecipe)}\n`);
mkdirSync(path.join(taskDir, 'artifacts', 'recipe-run', 'resolved-recipes'));
symlinkSync(
  outsideChild,
  path.join(
    taskDir,
    'artifacts',
    'recipe-run',
    'resolved-recipes',
    `${childDigest.slice('sha256:'.length)}.recipe.json`,
  ),
);
const rootRecipe = JSON.parse(readFileSync(path.join(taskDir, 'artifacts', 'recipe.json'), 'utf8'));
const rootCanonical = JSON.stringify(rootRecipe, (_key, value) => {
  if (!value || Array.isArray(value) || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  );
});
writeFileSync(
  path.join(taskDir, 'artifacts', 'recipe-run', 'recipe-resolution.json'),
  `${JSON.stringify({
    schema_version: 1,
    root: {
      ref: '$root',
      digest: `sha256:${createHash('sha256').update(rootCanonical).digest('hex')}`,
    },
    dependencies: [
      {
        ref: 'child',
        source: 'test',
        file: 'recipes/child.recipe.json',
        digest: childDigest,
        artifact: `resolved-recipes/${childDigest.slice('sha256:'.length)}.recipe.json`,
      },
    ],
    edges: [{ from: '$root', to: 'child' }],
  })}\n`,
);
result = spawnSync(process.execPath, [checker, taskDir], { encoding: 'utf8' });
assert.equal(result.status, 1);
assert.match(result.stderr, /resolves outside the task directory/i);

taskDir = mkdtempSync(path.join(tmpdir(), 'farmslot-agent-recipe-decision-required-'));
mkdirSync(path.join(taskDir, 'artifacts'), { recursive: true });
writeFileSync(
  path.join(taskDir, 'artifacts', 'recipe-decision.json'),
  `${JSON.stringify({
    version: 1,
    required: true,
    reason: 'A Core action exercises the changed behavior.',
    actionsChecked: ['metamask.perps.place_order'],
    claims: ['The rejected order is surfaced.'],
    recipePath: 'artifacts/recipe.json',
  })}\n`,
);
result = spawnSync(process.execPath, [checker, taskDir], { encoding: 'utf8' });
assert.equal(result.status, 1);
assert.match(result.stderr, /requires a recipe but artifacts\/recipe\.json is missing/);

const reviewerContractPath = path.join(taskDir, 'inputs', 'worker-terminal-contract.json');
mkdirSync(path.dirname(reviewerContractPath), { recursive: true });
writeFileSync(path.join(taskDir, 'artifacts', 'review-feedback.rev-claude.md'), '# ISSUES\n');
const reviewerContract = {
  schemaVersion: 1,
  flowType: 'review',
  requireSignal: true,
  commands: {
    complete: {
      report: 'artifacts/review-feedback.rev-claude.md',
      artifacts: ['artifacts/review-feedback.rev-claude.md'],
    },
    'no-change': {
      report: 'artifacts/review-feedback.rev-claude.md',
      artifacts: ['artifacts/review-feedback.rev-claude.md'],
    },
    blocked: { artifacts: [] },
  },
  whenPresent: [
    {
      path: 'artifacts/recipe.json',
      alsoRequire: ['artifacts/recipe-coverage.md'],
      requireRecipeQuality: true,
      requireRecipeCoverage: true,
    },
  ],
  resolvedAt: new Date().toISOString(),
  source: 'builtin',
};
writeFileSync(reviewerContractPath, `${JSON.stringify(reviewerContract)}\n`);
result = spawnSync(
  process.execPath,
  [checker, taskDir, '--contract', reviewerContractPath, '--terminal', 'complete'],
  { encoding: 'utf8' },
);
assert.equal(result.status, 0, result.stderr);

writeFileSync(
  reviewerContractPath,
  `${JSON.stringify({ ...reviewerContract, flowType: 'review-fix' })}\n`,
);
result = spawnSync(
  process.execPath,
  [checker, taskDir, '--contract', reviewerContractPath, '--terminal', 'complete'],
  { encoding: 'utf8' },
);
assert.equal(result.status, 1);
assert.match(result.stderr, /requires a recipe but artifacts\/recipe\.json is missing/);

taskDir = mkdtempSync(path.join(tmpdir(), 'farmslot-agent-recipe-decision-exempt-'));
mkdirSync(path.join(taskDir, 'artifacts'), { recursive: true });
writeFileSync(
  path.join(taskDir, 'artifacts', 'recipe-decision.json'),
  `${JSON.stringify({
    version: 1,
    required: false,
    reason: 'No declared Core action reaches the changed build-only path.',
    actionsChecked: ['metamask.perps.read_markets'],
    claims: ['The generated declaration exports the corrected type.'],
  })}\n`,
);
result = spawnSync(process.execPath, [checker, taskDir], { encoding: 'utf8' });
assert.equal(result.status, 0, result.stderr);

taskDir = mkdtempSync(path.join(tmpdir(), 'farmslot-agent-recipe-decision-empty-'));
mkdirSync(path.join(taskDir, 'artifacts'), { recursive: true });
writeFileSync(path.join(taskDir, 'artifacts', 'recipe-decision.json'), '');
result = spawnSync(process.execPath, [checker, taskDir], { encoding: 'utf8' });
assert.equal(result.status, 1);
assert.match(result.stderr, /recipe-decision\.json: invalid JSON/);

taskDir = mkdtempSync(path.join(tmpdir(), 'farmslot-agent-recipe-decision-blank-'));
mkdirSync(path.join(taskDir, 'artifacts'), { recursive: true });
writeFileSync(
  path.join(taskDir, 'artifacts', 'recipe-decision.json'),
  `${JSON.stringify({
    version: 1,
    required: false,
    reason: 'No declared action reaches the changed build-only path.',
    actionsChecked: [''],
    claims: ['  '],
  })}\n`,
);
result = spawnSync(process.execPath, [checker, taskDir], { encoding: 'utf8' });
assert.equal(result.status, 1);
assert.match(result.stderr, /actionsChecked: expected non-empty string array/);
assert.match(result.stderr, /claims: expected non-empty string array/);

taskDir = mkdtempSync(path.join(tmpdir(), 'farmslot-agent-terminal-contract-missing-'));
mkdirSync(path.join(taskDir, 'artifacts'), { recursive: true });
const missingContractPath = path.join(taskDir, 'missing-worker-terminal-contract.json');
result = spawnSync(
  process.execPath,
  [checker, taskDir, '--contract', missingContractPath, '--terminal', 'complete'],
  { encoding: 'utf8' },
);
assert.equal(result.status, 1);
assert.match(result.stderr, /explicit worker terminal contract missing/);

// Guard 1 & 2: stale-SHA evidence provenance and deterministic check count drift in pr-description.md.
// Run isolated case dirs concurrently against one temp git checkout to keep default-suite time < 5s.
function runCheckerAsync(scriptPath, targetTaskDir) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [scriptPath, targetTaskDir],
      { encoding: 'utf8' },
      (error, stdout, stderr) => {
        resolve({
          status: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
          stdout,
          stderr,
        });
      },
    );
  });
}

(async () => {
  const guardsStarted = performance.now();
  const guardRepo = mkdtempSync(path.join(tmpdir(), 'farmslot-agent-artifact-guards-'));
  const outsideRepo = mkdtempSync(path.join(tmpdir(), 'farmslot-agent-artifact-outside-'));
  try {
    const gitInit = (args) => {
      const res = spawnSync('git', args, { cwd: guardRepo, encoding: 'utf8' });
      assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
      return res.stdout.trim();
    };
    gitInit(['init', '--quiet']);
    writeFileSync(path.join(guardRepo, 'README.md'), '# guard fixture\n');
    gitInit(['add', 'README.md']);
    gitInit([
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--quiet',
      '-m',
      'chore: init guard fixture',
    ]);
    const headSha = gitInit(['rev-parse', 'HEAD']);
    const olderSha = headSha.startsWith('0') ? `1${'a'.repeat(39)}` : `0${'a'.repeat(39)}`;

    const recipe = {
      $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
      description: 'Finish the task proof.',
      workflow: {
        entry: 'done',
        nodes: { done: { action: 'end', status: 'pass' } },
      },
    };
    const canonical = JSON.stringify(recipe, (_key, value) => {
      if (!value || Array.isArray(value) || typeof value !== 'object') return value;
      return Object.fromEntries(
        Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
      );
    });
    const digest = `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
    const localLogText =
      '[ci-local] done step="lint" status=ok ms=500 (500ms)\n' +
      '\n[ci-local] summary steps=11 ok=11 failed=0 total_ms=12000 total=12.0s\n';
    const extraLogText = '\n[ci-extra] summary steps=4 ok=4 failed=0 total_ms=2000 total=2.0s\n';

    const makeGuardCase = (name, options) => {
      const dir = path.join(options.repo ?? guardRepo, '.sandbox', name);
      const attemptRel = 'recipe-runs/attempt-1';
      const attemptDir = path.join(dir, 'artifacts', attemptRel);
      mkdirSync(attemptDir, { recursive: true });
      writeFileSync(path.join(dir, 'artifacts', 'recipe.json'), `${JSON.stringify(recipe)}\n`);
      writeFileSync(path.join(attemptDir, 'recipe.json'), `${JSON.stringify(recipe)}\n`);
      writeFileSync(
        path.join(attemptDir, 'recipe-resolution.json'),
        `${JSON.stringify({
          schema_version: 1,
          root: { ref: 'task', digest },
          dependencies: [],
          edges: [],
        })}\n`,
      );
      writeFileSync(
        path.join(attemptDir, 'artifact-manifest.json'),
        `${JSON.stringify({ version: 1, runStatus: 'pass', artifacts: [] })}\n`,
      );
      writeFileSync(
        path.join(attemptDir, 'summary.json'),
        `${JSON.stringify({
          status: 'pass',
          total: 1,
          passed: 1,
          failed: 0,
          cause_counts: { subject: 0, harness: 0, environment: 0, unknown: 0 },
          ...options.summary,
        })}\n`,
      );
      writeFileSync(
        path.join(attemptDir, 'trace.json'),
        '[{"nodeId":"done","action":"end","ok":true}]\n',
      );
      writeFileSync(
        path.join(dir, 'artifacts', 'latest-valid-recipe-run.json'),
        `${JSON.stringify({ version: 1, relativeArtifactRoot: attemptRel })}\n`,
      );
      if (options.provenance) {
        writeFileSync(
          path.join(attemptDir, 'product-provenance.json'),
          `${JSON.stringify(options.provenance)}\n`,
        );
      }
      if (options.invocation) {
        writeFileSync(
          path.join(attemptDir, 'recipe-invocation.json'),
          `${JSON.stringify({ version: 1, ...options.invocation })}\n`,
        );
      }
      if (options.noRerunFile) {
        writeFileSync(
          path.join(dir, 'artifacts', options.noRerunFile.name),
          options.noRerunFile.content,
        );
      }
      const detDir = path.join(dir, 'artifacts', 'deterministic-checks', 'CHECKLIST.md');
      mkdirSync(detDir, { recursive: true });
      const localLogRel = 'artifacts/deterministic-checks/CHECKLIST.md/10-ci-local.log';
      writeFileSync(path.join(dir, localLogRel), localLogText);
      writeFileSync(
        path.join(detDir, '10.json'),
        `${JSON.stringify({
          schemaVersion: 1,
          checklist: 'CHECKLIST.md',
          stepNumber: 10,
          reference: 'ci.local_check',
          command: 'yarn ci:local',
          status: 'passed',
          exitCode: 0,
          startedAt: '2026-11-28T13:00:00.000Z',
          finishedAt: '2026-11-28T13:05:00.000Z',
          logPath: localLogRel,
          logHash: createHash('sha256').update(localLogText).digest('hex'),
        })}\n`,
      );
      if (options.includeSupersedingReviewFixReceipt) {
        const rfDir = path.join(dir, 'artifacts', 'deterministic-checks', 'REVIEW-FIX.md');
        mkdirSync(rfDir, { recursive: true });
        const rfLogText =
          '\n[ci-local] summary steps=12 ok=12 failed=0 total_ms=15000 total=15.0s\n';
        const rfLogRel = 'artifacts/deterministic-checks/REVIEW-FIX.md/4-review-fix.log';
        writeFileSync(path.join(dir, rfLogRel), rfLogText);
        writeFileSync(
          path.join(rfDir, '4.json'),
          `${JSON.stringify({
            schemaVersion: 1,
            checklist: 'REVIEW-FIX.md',
            stepNumber: 4,
            reference: 'ci.local_check',
            command: 'yarn ci:local',
            status: 'passed',
            exitCode: 0,
            startedAt: '2026-11-28T15:00:00.000Z',
            finishedAt: '2026-11-28T15:05:00.000Z',
            logPath: rfLogRel,
            logHash: createHash('sha256').update(rfLogText).digest('hex'),
          })}\n`,
        );
      }
      if (options.includeExtraReceipt) {
        const extraLogRel = 'artifacts/deterministic-checks/CHECKLIST.md/11-ci-extra.log';
        writeFileSync(path.join(dir, extraLogRel), extraLogText);
        writeFileSync(
          path.join(detDir, '11.json'),
          `${JSON.stringify({
            schemaVersion: 1,
            checklist: 'CHECKLIST.md',
            stepNumber: 11,
            reference: 'ci.extra_check',
            command: 'yarn ci:extra',
            status: 'passed',
            exitCode: 0,
            logPath: extraLogRel,
            logHash: createHash('sha256').update(extraLogText).digest('hex'),
          })}\n`,
        );
      }
      if (options.prDescription) {
        writeFileSync(path.join(dir, 'artifacts', 'pr-description.md'), options.prDescription);
      }
      return dir;
    };

    const staleAndDriftDir = makeGuardCase('stale-and-drift', {
      provenance: { schemaVersion: 1, git_ref: olderSha, dirty: false },
      includeExtraReceipt: true,
      prDescription:
        '# PR\n\n- Deterministic checks (`yarn ci:local`): 10/10 passed\n' +
        '- `yarn ci:local` — 8/8 passed\n' +
        '| `yarn ci:local` | 9/9 passed |\n' +
        '- `yarn ci:extra`: 3/4 passed\n',
    });
    const stalePlainRerunMdDir = makeGuardCase('stale-plain-rerun-md', {
      provenance: { schemaVersion: 1, git_ref: olderSha, dirty: false },
      noRerunFile: {
        name: 'no-rerun.md',
        content: 'Please rerun this recipe.\n',
      },
      prDescription: '# PR\n\n- `yarn ci:local`: 11/11 passed\n',
    });
    const staleContradictoryJsonDir = makeGuardCase('stale-contradictory-json', {
      provenance: { schemaVersion: 1, git_ref: olderSha, dirty: false },
      noRerunFile: {
        name: 'no-rerun.json',
        content: `${JSON.stringify({ rerun: false, decision: 'rerun', reason: 'Contradictory' })}\n`,
      },
      prDescription: '# PR\n\n- `yarn ci:local`: 11/11 passed\n',
    });
    const waivedMdDir = makeGuardCase('waived-md', {
      provenance: { schemaVersion: 1, git_ref: olderSha, dirty: false },
      noRerunFile: {
        name: 'no-rerun.md',
        content: 'decision: no-rerun\nreason: Docs-only edit after proof.\n',
      },
      prDescription: '# PR\n\n- `yarn ci:local` — 11/11 passed\n',
    });
    const supersededReceiptCleanDir = makeGuardCase('superseded-clean', {
      provenance: { schemaVersion: 1, git_ref: headSha, dirty: false },
      includeSupersedingReviewFixReceipt: true,
      prDescription:
        '# PR\n\n- Deterministic CI (`yarn ci:local`): 12/12 steps passed (`artifacts/deterministic-checks/REVIEW-FIX.md/4-review-fix.log`)\n' +
        '- `yarn ci:local` — 12/12 passed\n',
    });
    const supersededReceiptStaleCountDir = makeGuardCase('superseded-stale', {
      provenance: { schemaVersion: 1, git_ref: headSha, dirty: false },
      includeSupersedingReviewFixReceipt: true,
      prDescription: '# PR\n\n- `yarn ci:local`: 11/11 passed\n',
    });
    const staleSourceShaOppositeDecisionDir = makeGuardCase('stale-opposite-decision', {
      provenance: { schemaVersion: 1, sourceSha: olderSha, dirty: false },
      noRerunFile: {
        name: 'no-rerun.json',
        content: `${JSON.stringify({ rerun: true, reason: 'Must rerun on new head' })}\n`,
      },
      prDescription: '# PR\n\n- `yarn ci:local`: 11/11 passed\n',
    });
    const staleUnrelatedDecisionDir = makeGuardCase('stale-unrelated-decision', {
      provenance: { schemaVersion: 1, git_ref: olderSha, dirty: false },
      noRerunFile: {
        name: 'no-rerun.json',
        content: `${JSON.stringify({ note: 'unrelated object without rerun=false or reason' })}\n`,
      },
      prDescription: '# PR\n\n- `yarn ci:local`: 11/11 passed\n',
    });
    const staleNonShaGitRefDir = makeGuardCase('stale-non-sha-git-ref', {
      provenance: {
        schemaVersion: 1,
        git_ref: 'feat/manual-000216-branch-name',
        sourceSha: olderSha,
        dirty: false,
      },
      noRerunFile: {
        name: 'no-rerun.json',
        content: `${JSON.stringify({ rerun: false, reason: '   ' })}\n`,
      },
      prDescription: '# PR\n\n- `yarn ci:local`: 11/11 passed\n',
    });
    const waivedJsonDir = makeGuardCase('waived-json', {
      provenance: { schemaVersion: 1, git_ref: olderSha, dirty: false },
      noRerunFile: {
        name: 'no-rerun.json',
        content: `${JSON.stringify({ rerun: false, reason: 'Docs-only edit after proof' })}\n`,
      },
      prDescription: '# PR\n\n- `yarn ci:local`: 11/11 passed\n',
    });
    const cleanMixedMultiReceiptDir = makeGuardCase('clean-mixed-multi', {
      provenance: { schemaVersion: 1, git_ref: headSha, dirty: false },
      includeExtraReceipt: true,
      prDescription:
        [
          '# PR',
          '',
          '- `yarn ci:local`: 11/11, 3/3 tests passed',
          '- `yarn ci:local` (11/28): 11/11 passed (21/21 unit tests)',
          '- Ran `yarn ci:local` on 11/28: 11/11 steps passed (tests: 3/3)',
          '- Deterministic checks: 4/4 passed',
          '- `yarn ci:extra`: 4/4 passed',
          '| `yarn ci:local` | 11/11 passed | 3/3 unit tests |',
          '',
          '```json',
          '{"example": "yarn ci:local 10/10 inside fenced code is ignored"}',
          '```',
        ].join('\n') + '\n',
    });
    // Runner-recorded summary provenance binds attempts that carry no product-provenance.json.
    const summaryProvenanceCases = {
      'clean at HEAD': [{ sourceCommit: headSha, sourceDirty: false }, []],
      'non-Git target': [{}, []],
      'older commit': [
        { sourceCommit: olderSha, sourceDirty: false },
        [/summary\.json records sourceCommit=[0-9a-f]{40} which does not match current HEAD/],
      ],
      'dirty at an older commit': [
        { sourceCommit: olderSha, sourceDirty: true },
        [/summary\.json records sourceCommit=[0-9a-f]{40} which does not match current HEAD/],
      ],
      'dirty at HEAD': [
        { sourceCommit: headSha, sourceDirty: true },
        [/summary\.json records sourceDirty=true at sourceCommit=[0-9a-f]{40}/],
      ],
      // The runner writes the same observation into both documents.
      'invocation records provenance the summary lost': [
        {},
        [/summary\.json sourceCommit, sourceDirty differ from .*recipe-invocation\.json/],
        undefined,
        { sourceCommit: headSha, sourceDirty: false },
      ],
      'summary provenance without an invocation': [
        { sourceCommit: headSha, sourceDirty: false },
        [/summary\.json sourceCommit, sourceDirty, sourceRoot differ from/],
        undefined,
        null,
      ],
      'dirty at HEAD with a no-rerun decision': [
        { sourceCommit: headSha, sourceDirty: true },
        [],
        {
          name: 'no-rerun.md',
          content: 'decision: no-rerun\nreason: Docs-only edit after proof.\n',
        },
      ],
    };
    const summaryProvenanceDirs = Object.entries(summaryProvenanceCases).map(
      ([name, [summary, expected, noRerunFile, invocation = summary]], index) => [
        name,
        makeGuardCase(`summary-provenance-${index}`, {
          summary,
          noRerunFile,
          ...(invocation ? { invocation } : {}),
        }),
        expected,
      ],
    );

    const summaryDir = (name) => summaryProvenanceDirs.find(([entry]) => entry === name)[1];

    // Fast in-process evaluation of all guard cases (avoids per-case Node startup overhead).
    const { evaluateArtifactContractGuards } = await import(pathToFileURL(checker).href);
    // A blind eval trial never commits: a dirty run at HEAD is its final evidence.
    const uncommitted = { headSha, uncommittedOutput: true };
    assert.deepEqual(
      evaluateArtifactContractGuards(summaryDir('clean at HEAD'), uncommitted),
      [],
      'an unchanged tree keeps its clean evidence',
    );
    assert.match(
      evaluateArtifactContractGuards(summaryDir('dirty at an older commit'), uncommitted).join(),
      /does not match current HEAD/,
      'uncommitted output still binds evidence to its base commit',
    );
    const staleIssues = evaluateArtifactContractGuards(staleAndDriftDir, { headSha });
    assert.ok(
      staleIssues.some((msg) => /stale evidence provenance.*git_ref=/i.test(msg)),
      staleIssues.join('\n'),
    );
    assert.ok(staleIssues.some((msg) => /cites 10\/10.*recorded 11\/11/.test(msg)));
    assert.ok(staleIssues.some((msg) => /cites 8\/8.*recorded 11\/11/.test(msg)));
    assert.ok(staleIssues.some((msg) => /cites 9\/9.*recorded 11\/11/.test(msg)));
    assert.ok(staleIssues.some((msg) => /cites 3\/4 for ci\.extra_check.*recorded 4\/4/.test(msg)));

    assert.ok(
      evaluateArtifactContractGuards(stalePlainRerunMdDir, { headSha }).some((msg) =>
        /stale evidence provenance/i.test(msg),
      ),
      'plain-text rerun instruction in no-rerun.md must not waive stale SHA',
    );
    assert.ok(
      evaluateArtifactContractGuards(staleContradictoryJsonDir, { headSha }).some((msg) =>
        /stale evidence provenance/i.test(msg),
      ),
      'contradictory rerun=false + decision=rerun must not waive stale SHA',
    );
    assert.deepEqual(
      evaluateArtifactContractGuards(waivedMdDir, { headSha }),
      [],
      'explicit markdown decision: no-rerun + reason must waive stale SHA and accept em-dash count',
    );
    assert.deepEqual(
      evaluateArtifactContractGuards(supersededReceiptCleanDir, { headSha }),
      [],
      'superseding REVIEW-FIX 12/12 receipt must not conflict with older 11/11 CHECKLIST receipt',
    );
    assert.ok(
      evaluateArtifactContractGuards(supersededReceiptStaleCountDir, { headSha }).some((msg) =>
        /cites 11\/11.*4-review-fix\.log recorded 12\/12/.test(msg),
      ),
      'stale 11/11 count must fail against authoritative 12/12 REVIEW-FIX receipt',
    );

    const oppositeIssues = evaluateArtifactContractGuards(staleSourceShaOppositeDecisionDir, {
      headSha,
    });
    assert.ok(
      oppositeIssues.some((msg) => /stale evidence provenance.*sourceSha=/i.test(msg)),
      'opposite {"rerun":true} must not waive stale SHA',
    );

    const unrelatedIssues = evaluateArtifactContractGuards(staleUnrelatedDecisionDir, { headSha });
    assert.ok(
      unrelatedIssues.some((msg) => /stale evidence provenance.*git_ref=/i.test(msg)),
      'unrelated JSON object must not waive stale SHA',
    );

    const nonShaGitRefIssues = evaluateArtifactContractGuards(staleNonShaGitRefDir, { headSha });
    assert.ok(
      nonShaGitRefIssues.some((msg) => /stale evidence provenance.*sourceSha=/i.test(msg)),
      'non-SHA git_ref must still check stale sourceSha and empty-reason JSON must not waive',
    );

    assert.deepEqual(
      evaluateArtifactContractGuards(waivedJsonDir, { headSha }),
      [],
      'affirmative no-rerun.json with reason must waive stale SHA',
    );
    assert.deepEqual(
      evaluateArtifactContractGuards(cleanMixedMultiReceiptDir, { headSha }),
      [],
      'clean mixed-count multi-receipt PR description must pass',
    );
    for (const [name, dir, expected] of summaryProvenanceDirs) {
      const issues = evaluateArtifactContractGuards(dir, { headSha });
      assert.equal(
        issues.length,
        expected.length,
        `summary provenance ${name}: ${issues.join('\n')}`,
      );
      expected.forEach((pattern, index) =>
        assert.match(issues[index], pattern, `summary provenance ${name}`),
      );
    }

    // A task bound outside the checkout the runner observed: HEAD comes from the recorded root.
    const targetRepo = path.join(outsideRepo, 'target-checkout');
    mkdirSync(targetRepo);
    const targetGit = (args) => {
      const res = spawnSync('git', args, { cwd: targetRepo, encoding: 'utf8' });
      assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
      return res.stdout.trim();
    };
    targetGit(['init', '--quiet']);
    writeFileSync(path.join(targetRepo, 'app.txt'), 'target\n');
    targetGit(['add', 'app.txt']);
    targetGit([
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--quiet',
      '-m',
      'chore: target',
    ]);
    const targetSha = targetGit(['rev-parse', 'HEAD']);
    assert.notEqual(targetSha, headSha);
    // A harness package: the runner's summary and invocation plus product-provenance.json.
    const boundCase = (name, summary, { repo = guardRepo, provenance, invocation } = {}) => {
      const attemptDir = path.join(repo, '.sandbox', name, 'artifacts', 'recipe-runs', 'attempt-1');
      const source = { ...summary, sourceRoot: path.relative(attemptDir, summary.sourceRoot) };
      return makeGuardCase(name, {
        repo,
        summary: source,
        invocation: { ...source, ...invocation },
        ...(provenance ? { provenance } : {}),
      });
    };
    assert.deepEqual(
      evaluateArtifactContractGuards(
        boundCase(
          'bound-target-clean',
          { sourceCommit: targetSha, sourceDirty: false, sourceRoot: targetRepo },
          { provenance: { schemaVersion: 1, git_ref: targetSha, dirty: false } },
        ),
      ),
      [],
      'a clean run at the bound checkout HEAD passes although the task checkout has another HEAD',
    );
    // Uncommitted output: a clean run is current until a tracked file changes after it.
    const cleanRun = boundCase('bound-target-uncommitted', {
      sourceCommit: targetSha,
      sourceDirty: false,
      sourceRoot: targetRepo,
    });
    assert.deepEqual(evaluateArtifactContractGuards(cleanRun, { uncommittedOutput: true }), []);
    const trackedFile = path.join(targetRepo, targetGit(['ls-files']).split('\n')[0]);
    const trackedBytes = readFileSync(trackedFile);
    writeFileSync(trackedFile, 'edited after the run\n');
    assert.match(
      evaluateArtifactContractGuards(cleanRun, { uncommittedOutput: true }).join(),
      /records a run at sourceCommit=.* predates the working tree's latest tracked change/,
    );
    // A dirty run is current until a later edit, or until its change is reverted.
    const dirtyRun = (name, endedAt) =>
      evaluateArtifactContractGuards(
        boundCase(name, {
          sourceCommit: targetSha,
          sourceDirty: true,
          sourceRoot: targetRepo,
          endedAt: new Date(endedAt).toISOString(),
        }),
        { uncommittedOutput: true },
      );
    assert.deepEqual(dirtyRun('uncommitted-after-edit', Date.now() + 1000), []);
    assert.match(dirtyRun('uncommitted-then-edited', Date.now() - 60_000).join(), /predates/);
    writeFileSync(trackedFile, trackedBytes);
    assert.match(dirtyRun('uncommitted-reverted', Date.now() + 1000).join(), /predates/);
    const boundStale = evaluateArtifactContractGuards(
      boundCase('bound-target-stale', {
        sourceCommit: headSha,
        sourceDirty: false,
        sourceRoot: targetRepo,
      }),
    );
    assert.equal(boundStale.length, 1, boundStale.join('\n'));
    assert.match(boundStale[0], new RegExp(`does not match current HEAD ${targetSha}`));
    const boundMissing = evaluateArtifactContractGuards(
      boundCase('bound-target-missing', {
        sourceCommit: targetSha,
        sourceDirty: false,
        sourceRoot: path.join(outsideRepo, 'removed-checkout'),
      }),
    );
    assert.equal(boundMissing.length, 1, boundMissing.join('\n'));
    assert.match(
      boundMissing[0],
      /records sourceRoot .*removed-checkout, which is not a readable Git checkout/,
    );

    const edited = evaluateArtifactContractGuards(
      boundCase(
        'bound-target-edited',
        { sourceCommit: targetSha, sourceDirty: false, sourceRoot: targetRepo },
        { invocation: { sourceDirty: true } },
      ),
    );
    assert.equal(edited.length, 1, edited.join('\n'));
    assert.match(edited[0], /summary\.json sourceDirty differ from .*recipe-invocation\.json/);

    // A worktree of the task's own repository answers to the task's publication head.
    const staleWorktree = path.join(outsideRepo, 'stale-worktree');
    targetGit(['worktree', 'add', '--quiet', '--detach', staleWorktree, 'HEAD']);
    // An independent clone has its own Git directory but the same repository lineage.
    const staleClone = path.join(outsideRepo, 'stale-clone');
    targetGit(['clone', '--quiet', targetRepo, staleClone]);
    targetGit([
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--quiet',
      '--allow-empty',
      '-m',
      'chore: advance task',
    ]);
    const advancedSha = targetGit(['rev-parse', 'HEAD']);
    const worktreeStale = evaluateArtifactContractGuards(
      boundCase(
        'worktree-stale',
        { sourceCommit: targetSha, sourceDirty: false, sourceRoot: staleWorktree },
        { repo: targetRepo, provenance: { schemaVersion: 1, git_ref: targetSha, dirty: false } },
      ),
    );
    assert.equal(worktreeStale.length, 2, worktreeStale.join('\n'));
    for (const issue of worktreeStale)
      assert.match(issue, new RegExp(`does not match current HEAD ${advancedSha}`));
    const cloneStale = evaluateArtifactContractGuards(
      boundCase(
        'clone-stale',
        { sourceCommit: targetSha, sourceDirty: false, sourceRoot: staleClone },
        { repo: targetRepo, provenance: { schemaVersion: 1, git_ref: targetSha, dirty: false } },
      ),
    );
    assert.equal(cloneStale.length, 2, cloneStale.join('\n'));
    for (const issue of cloneStale)
      assert.match(issue, new RegExp(`does not match current HEAD ${advancedSha}`));

    // End-to-end CLI verification through both delegated entrypoints in parallel.
    const outsideTaskDir = path.join(outsideRepo, 'task-outside');
    const outsideAttemptDir = path.join(outsideTaskDir, 'artifacts', 'recipe-runs', 'attempt-1');
    mkdirSync(outsideAttemptDir, { recursive: true });
    writeFileSync(
      path.join(outsideTaskDir, 'artifacts', 'recipe.json'),
      `${JSON.stringify(recipe)}\n`,
    );
    writeFileSync(path.join(outsideAttemptDir, 'recipe.json'), `${JSON.stringify(recipe)}\n`);
    writeFileSync(
      path.join(outsideAttemptDir, 'recipe-resolution.json'),
      `${JSON.stringify({ schema_version: 1, root: { ref: 'task', digest }, dependencies: [], edges: [] })}\n`,
    );
    writeFileSync(
      path.join(outsideAttemptDir, 'artifact-manifest.json'),
      `${JSON.stringify({ version: 1, runStatus: 'pass', artifacts: [] })}\n`,
    );
    writeFileSync(
      path.join(outsideAttemptDir, 'summary.json'),
      `${JSON.stringify({ status: 'pass', total: 1, passed: 1, failed: 0, cause_counts: { subject: 0, harness: 0, environment: 0, unknown: 0 } })}\n`,
    );
    writeFileSync(
      path.join(outsideAttemptDir, 'trace.json'),
      '[{"nodeId":"done","action":"end","ok":true}]\n',
    );
    writeFileSync(
      path.join(outsideTaskDir, 'artifacts', 'latest-valid-recipe-run.json'),
      `${JSON.stringify({ version: 1, relativeArtifactRoot: 'recipe-runs/attempt-1' })}\n`,
    );
    writeFileSync(
      path.join(outsideAttemptDir, 'product-provenance.json'),
      `${JSON.stringify({ schemaVersion: 1, git_ref: olderSha, dirty: false })}\n`,
    );
    const [
      recoverable,
      dirtyAtHead,
      dirtyAtOlder,
      qualityDelegateFail,
      skillsDelegateClean,
      outsideRepoSkip,
    ] = await Promise.all([
      runCheckerAsync(checker, summaryDir('older commit')),
      runCheckerAsync(checker, summaryDir('dirty at HEAD')),
      runCheckerAsync(checker, summaryDir('dirty at an older commit')),
      runCheckerAsync(syncedCheckers[1], staleAndDriftDir),
      runCheckerAsync(syncedCheckers[2], cleanMixedMultiReceiptDir),
      runCheckerAsync(syncedCheckers[0], outsideTaskDir),
    ]);
    // A rerun on HEAD settles an attempt from an older commit. Any other issue beside it, or a
    // dirty tree that a rerun would record again, is not marked recoverable.
    assert.equal(recoverable.status, 1);
    assert.match(recoverable.stdout, /^TASK_ARTIFACT_CONTRACT_RECOVERABLE$/m, recoverable.stderr);
    for (const refused of [dirtyAtHead, dirtyAtOlder, qualityDelegateFail]) {
      assert.equal(refused.status, 1);
      assert.doesNotMatch(refused.stdout, /TASK_ARTIFACT_CONTRACT_RECOVERABLE/);
    }
    assert.equal(
      qualityDelegateFail.status,
      1,
      `${syncedCheckers[1]} must reject stale SHA and count drift`,
    );
    assert.match(qualityDelegateFail.stderr, /stale evidence provenance.*git_ref=/i);
    assert.match(qualityDelegateFail.stderr, /cites 10\/10.*recorded 11\/11/);
    assert.equal(
      skillsDelegateClean.status,
      0,
      `${syncedCheckers[2]} must pass clean mixed-count multi-receipt run: ${skillsDelegateClean.stderr}`,
    );
    assert.equal(
      outsideRepoSkip.status,
      0,
      `taskDir outside any git checkout must not borrow process.cwd() HEAD: ${outsideRepoSkip.stderr}`,
    );

    console.log(
      `stale-SHA & count-drift guard cases: ${(performance.now() - guardsStarted).toFixed(1)} ms`,
    );
  } finally {
    rmSync(guardRepo, { recursive: true, force: true });
    rmSync(outsideRepo, { recursive: true, force: true });
  }

  // pr-complete must never refuse completion on missing/skipped/inherited recipes,
  // while still validating a fresh task-local recipe run and keeping fix-bug/dev strict.
  const prCompleteRoot = mkdtempSync(path.join(tmpdir(), 'farmslot-pr-complete-contract-'));
  try {
    const recipe = {
      $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
      description: 'Finish the task proof.',
      workflow: {
        entry: 'done',
        nodes: { done: { action: 'end', status: 'pass' } },
      },
    };
    const canonical = JSON.stringify(recipe, (_key, value) => {
      if (!value || Array.isArray(value) || typeof value !== 'object') return value;
      return Object.fromEntries(
        Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
      );
    });
    const digest = `sha256:${createHash('sha256').update(canonical).digest('hex')}`;

    function writeBasePrCompleteTask(name, frozenContractOverrides = {}) {
      const dir = path.join(prCompleteRoot, name);
      mkdirSync(path.join(dir, 'artifacts'), { recursive: true });
      mkdirSync(path.join(dir, 'inputs'), { recursive: true });
      writeFileSync(path.join(dir, 'artifacts/learnings.md'), '- Addressed review feedback.\n');
      writeFileSync(path.join(dir, 'artifacts/comments-report.md'), '# Comments handled\n');
      const contractPath = path.join(dir, 'inputs/worker-terminal-contract.json');
      writeFileSync(
        contractPath,
        JSON.stringify({
          schemaVersion: 1,
          flowType: 'pr-complete',
          requireSignal: true,
          recordedEvidenceContractVersion: 1,
          commands: {
            complete: {
              report: 'artifacts/comments-report.md',
              artifacts: ['artifacts/learnings.md', 'artifacts/comments-report.md'],
            },
            'no-change': {
              report: 'artifacts/no-change-report.md',
              artifacts: ['artifacts/learnings.md', 'artifacts/no-change-report.md'],
            },
            blocked: { artifacts: [] },
          },
          // Simulate an already-frozen contract on disk that still carried recipe whenPresent rules.
          whenPresent: [
            {
              path: 'artifacts/recipe.json',
              alsoRequire: ['artifacts/recipe-coverage.md', 'artifacts/evidence-manifest.json'],
              requireRecipeQuality: true,
              requireRecipeCoverage: true,
            },
            {
              path: 'subtasks/fs-review.md',
              alsoRequire: ['subtasks/fs-review-SIGNAL.json', 'artifacts/review.md'],
            },
          ],
          resolvedAt: '2026-06-01T00:00:00.000Z',
          source: 'project',
          ...frozenContractOverrides,
        }),
      );
      return { dir, contractPath };
    }

    // 1. pr-complete with NO recipe completes cleanly.
    {
      const { dir, contractPath } = writeBasePrCompleteTask('no-recipe');
      const res = spawnSync(
        process.execPath,
        [checker, dir, '--contract', contractPath, '--terminal', 'complete'],
        { encoding: 'utf8' },
      );
      assert.equal(res.status, 0, res.stderr);
    }

    // 2. pr-complete with inherited artifacts/recipe.json and NO latest-valid-recipe-run.json completes cleanly
    //    (even with an already-frozen contract containing recipe whenPresent rules).
    {
      const { dir, contractPath } = writeBasePrCompleteTask('inherited-recipe-no-pointer');
      writeFileSync(path.join(dir, 'artifacts/recipe.json'), `${JSON.stringify(recipe)}\n`);
      const res = spawnSync(
        process.execPath,
        [
          checker,
          dir,
          '--contract',
          contractPath,
          '--terminal',
          'complete',
          '--require-recipe-quality-if-recipe',
          '--require-recipe-coverage-if-recipe',
        ],
        { encoding: 'utf8' },
      );
      assert.equal(res.status, 0, res.stderr);

      // Non-recipe whenPresent rules (e.g. subtasks/fs-review.md) remain enforced.
      mkdirSync(path.join(dir, 'subtasks'), { recursive: true });
      writeFileSync(path.join(dir, 'subtasks/fs-review.md'), '# Review\n');
      const withSubtaskMissing = spawnSync(
        process.execPath,
        [checker, dir, '--contract', contractPath, '--terminal', 'complete'],
        { encoding: 'utf8' },
      );
      assert.equal(withSubtaskMissing.status, 1);
      assert.match(withSubtaskMissing.stderr, /artifacts\/review\.md/);
    }

    // 3. pr-complete with inherited artifacts/recipe.json and an INCOMPLETE inherited-family-package pointer completes cleanly.
    {
      const { dir, contractPath } = writeBasePrCompleteTask('incomplete-inherited-pointer');
      writeFileSync(path.join(dir, 'artifacts/recipe.json'), `${JSON.stringify(recipe)}\n`);
      const brokenPkg = path.join(dir, 'artifacts/recipe-runs/inherited-parent-1');
      mkdirSync(brokenPkg, { recursive: true });
      writeFileSync(
        path.join(brokenPkg, 'evidence-manifest.json'),
        JSON.stringify({
          version: 1,
          standalone: [{ label: 'Missing still', file: 'missing.png' }],
        }),
      );
      writeFileSync(
        path.join(dir, 'artifacts/latest-valid-recipe-run.json'),
        JSON.stringify({
          version: 1,
          runId: 'inherited-parent-1',
          relativeArtifactRoot: 'recipe-runs/inherited-parent-1',
          updatedAt: '2026-06-01T00:00:00.000Z',
          source: 'inherited-family-package',
          sourceRunId: 'parent-1',
        }),
      );
      const res = spawnSync(
        process.execPath,
        [checker, dir, '--contract', contractPath, '--terminal', 'complete'],
        { encoding: 'utf8' },
      );
      assert.equal(res.status, 0, res.stderr);
    }

    // 4. pr-complete with a FRESH task-local latest-valid-recipe-run.json still validates that fresh package.
    {
      const { dir, contractPath } = writeBasePrCompleteTask('fresh-local-run');
      writeFileSync(path.join(dir, 'artifacts/recipe.json'), `${JSON.stringify(recipe)}\n`);
      const freshPkg = path.join(dir, 'artifacts/recipe-runs/fresh-1');
      mkdirSync(freshPkg, { recursive: true });
      writeFileSync(
        path.join(dir, 'artifacts/latest-valid-recipe-run.json'),
        JSON.stringify({
          version: 1,
          runId: 'fresh-1',
          relativeArtifactRoot: 'recipe-runs/fresh-1',
          updatedAt: '2026-06-01T00:00:00.000Z',
        }),
      );
      // Incomplete fresh package must fail validation.
      const badFresh = spawnSync(
        process.execPath,
        [checker, dir, '--contract', contractPath, '--terminal', 'complete'],
        { encoding: 'utf8' },
      );
      assert.equal(badFresh.status, 1, 'incomplete fresh task-local recipe run must fail');
      assert.match(badFresh.stderr, /recipe-runs\/fresh-1\/recipe\.json is missing/);

      // Complete fresh package must pass validation (without requiring recipe-coverage.md).
      writeFileSync(path.join(freshPkg, 'recipe.json'), `${JSON.stringify(recipe)}\n`);
      writeFileSync(
        path.join(freshPkg, 'recipe-resolution.json'),
        `${JSON.stringify({ schema_version: 1, root: { ref: 'task', digest }, dependencies: [], edges: [] })}\n`,
      );
      writeFileSync(
        path.join(freshPkg, 'artifact-manifest.json'),
        `${JSON.stringify({ version: 1, runStatus: 'pass', artifacts: [] })}\n`,
      );
      writeFileSync(
        path.join(freshPkg, 'summary.json'),
        `${JSON.stringify({ status: 'pass', total: 1, passed: 1, failed: 0, cause_counts: { subject: 0, harness: 0, environment: 0, unknown: 0 } })}\n`,
      );
      writeFileSync(
        path.join(freshPkg, 'trace.json'),
        '[{"nodeId":"done","action":"end","ok":true}]\n',
      );
      const goodFresh = spawnSync(
        process.execPath,
        [checker, dir, '--contract', contractPath, '--terminal', 'complete'],
        { encoding: 'utf8' },
      );
      assert.equal(goodFresh.status, 0, goodFresh.stderr);
    }

    // 5. fix-bug and dev still enforce the strict recipe contract unchanged.
    for (const strictFlow of ['fix-bug', 'dev']) {
      const { dir, contractPath } = writeBasePrCompleteTask(`strict-${strictFlow}`, {
        flowType: strictFlow,
        commands: {
          complete: {
            report: 'artifacts/pr-description.md',
            artifacts: ['artifacts/learnings.md', 'artifacts/pr-description.md'],
          },
          'no-change': {
            report: 'artifacts/no-change-report.md',
            artifacts: ['artifacts/learnings.md', 'artifacts/no-change-report.md'],
          },
          blocked: { artifacts: [] },
        },
      });
      writeFileSync(path.join(dir, 'artifacts/pr-description.md'), '# PR\n');
      writeFileSync(path.join(dir, 'artifacts/recipe.json'), `${JSON.stringify(recipe)}\n`);
      const strictRes = spawnSync(
        process.execPath,
        [checker, dir, '--contract', contractPath, '--terminal', 'complete'],
        { encoding: 'utf8' },
      );
      assert.equal(strictRes.status, 1, `${strictFlow} must refuse completion without recipe run`);
      assert.match(strictRes.stderr, /latest-valid-recipe-run\.json is missing/);
      assert.match(strictRes.stderr, /recipe-coverage\.md/);
    }
  } finally {
    rmSync(prCompleteRoot, { recursive: true, force: true });
  }
  process.stdout.write('agent-runtime artifact contract tests: ok\n');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
