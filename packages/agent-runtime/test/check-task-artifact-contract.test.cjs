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
const { spawnSync } = require('node:child_process');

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
const guardsStarted = performance.now();
const guardRepo = mkdtempSync(path.join(tmpdir(), 'farmslot-agent-artifact-guards-'));
try {
  const runGit = (...args) => {
    const out = spawnSync('git', args, { cwd: guardRepo, encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    return out.stdout.trim();
  };
  runGit('init', '-q');
  runGit('config', 'user.email', 'test@example.com');
  runGit('config', 'user.name', 'Test User');
  writeFileSync(path.join(guardRepo, 'file.txt'), 'v1\n');
  runGit('add', '.');
  runGit('commit', '-qm', 'chore: base');
  const olderSha = runGit('rev-parse', 'HEAD');
  writeFileSync(path.join(guardRepo, 'file.txt'), 'v2\n');
  runGit('add', '.');
  runGit('commit', '-qm', 'chore: head');
  const headSha = runGit('rev-parse', 'HEAD');

  const guardTaskDir = path.join(guardRepo, '.sandbox', 'task');
  const attemptRel = 'recipe-runs/attempt-1';
  const attemptDir = path.join(guardTaskDir, 'artifacts', attemptRel);
  mkdirSync(attemptDir, { recursive: true });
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
  writeFileSync(path.join(guardTaskDir, 'artifacts', 'recipe.json'), `${JSON.stringify(recipe)}\n`);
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
    })}\n`,
  );
  writeFileSync(
    path.join(attemptDir, 'trace.json'),
    '[{"nodeId":"done","action":"end","ok":true}]\n',
  );
  writeFileSync(
    path.join(guardTaskDir, 'artifacts', 'latest-valid-recipe-run.json'),
    `${JSON.stringify({ version: 1, relativeArtifactRoot: attemptRel })}\n`,
  );

  const detDir = path.join(guardTaskDir, 'artifacts', 'deterministic-checks', 'CHECKLIST.md');
  mkdirSync(detDir, { recursive: true });
  const logRel = 'artifacts/deterministic-checks/CHECKLIST.md/10-ci-local.log';
  const logText =
    '[ci-local] done step="lint" status=ok ms=500 (500ms)\n' +
    '\n[ci-local] summary steps=14 ok=14 failed=0 total_ms=12000 total=12.0s\n';
  writeFileSync(path.join(guardTaskDir, logRel), logText);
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
      logPath: logRel,
      logHash: createHash('sha256').update(logText).digest('hex'),
    })}\n`,
  );

  const provenanceFile = path.join(attemptDir, 'product-provenance.json');
  const prDescFile = path.join(guardTaskDir, 'artifacts', 'pr-description.md');
  const noRerunFile = path.join(guardTaskDir, 'artifacts', 'no-rerun.md');

  // Verify every guard detail against the canonical script.
  writeFileSync(
    provenanceFile,
    `${JSON.stringify({ schemaVersion: 1, git_ref: olderSha, dirty: false })}\n`,
  );
  writeFileSync(prDescFile, '# PR\n\n- `yarn ci:local`: 14/14 passed\n');
  const staleGitRef = spawnSync(process.execPath, [checker, guardTaskDir], { encoding: 'utf8' });
  assert.equal(staleGitRef.status, 1, 'canonical checker must reject stale git_ref');
  assert.match(staleGitRef.stderr, /stale evidence provenance.*git_ref=/i);

  writeFileSync(
    provenanceFile,
    `${JSON.stringify({ schemaVersion: 1, sourceSha: olderSha, dirty: false })}\n`,
  );
  const staleSourceSha = spawnSync(process.execPath, [checker, guardTaskDir], {
    encoding: 'utf8',
  });
  assert.equal(staleSourceSha.status, 1, 'canonical checker must reject stale sourceSha');
  assert.match(staleSourceSha.stderr, /stale evidence provenance.*sourceSha=/i);

  writeFileSync(noRerunFile, 'Only PR notes changed after proof; no rerun required.\n');
  const waived = spawnSync(process.execPath, [checker, guardTaskDir], { encoding: 'utf8' });
  assert.equal(waived.status, 0, `canonical checker must allow no-rerun: ${waived.stderr}`);
  rmSync(noRerunFile);

  writeFileSync(
    provenanceFile,
    `${JSON.stringify({ schemaVersion: 1, git_ref: headSha, dirty: false })}\n`,
  );
  writeFileSync(prDescFile, '# PR\n\n- Deterministic checks (`yarn ci:local`): 13/13 passed\n');
  const countDrift = spawnSync(process.execPath, [checker, guardTaskDir], { encoding: 'utf8' });
  assert.equal(countDrift.status, 1, 'canonical checker must reject mismatched count');
  assert.match(countDrift.stderr, /cites 13\/13.*recorded 14\/14/);

  writeFileSync(
    prDescFile,
    '# PR\n\n| Check | Result |\n| --- | --- |\n| `yarn ci:local` | 13/13 passed |\n',
  );
  const tableDrift = spawnSync(process.execPath, [checker, guardTaskDir], { encoding: 'utf8' });
  assert.equal(tableDrift.status, 1, 'canonical checker must reject table count drift');
  assert.match(tableDrift.stderr, /cites 13\/13.*recorded 14\/14/);

  // Verify the synced delegates (scripts/quality/ and packages/skills/scripts/) enforce both guards.
  writeFileSync(
    provenanceFile,
    `${JSON.stringify({ schemaVersion: 1, git_ref: olderSha, dirty: false })}\n`,
  );
  for (const delegatePath of syncedCheckers.slice(1)) {
    const bothFail = spawnSync(process.execPath, [delegatePath, guardTaskDir], {
      encoding: 'utf8',
    });
    assert.equal(bothFail.status, 1, `${delegatePath} must reject stale SHA and count drift`);
    assert.match(bothFail.stderr, /stale evidence provenance.*git_ref=/i);
    assert.match(bothFail.stderr, /cites 13\/13.*recorded 14\/14/);
  }

  // Clean matching HEAD + matching 14/14 (with unrelated unit test / AC counts & fenced code) passes across all entrypoints.
  writeFileSync(
    provenanceFile,
    `${JSON.stringify({ schemaVersion: 1, git_ref: headSha, dirty: false })}\n`,
  );
  writeFileSync(
    prDescFile,
    [
      '# PR',
      '',
      '- Unit tests: 5/5 passed; AC coverage: 3/3 ACs proven',
      '- `yarn ci:local`: 14/14 steps passed',
      '',
      '```json',
      '{"example": "yarn ci:local 13/13 inside fenced code is ignored"}',
      '```',
    ].join('\n') + '\n',
  );
  for (const scriptPath of syncedCheckers) {
    const clean = spawnSync(process.execPath, [scriptPath, guardTaskDir], { encoding: 'utf8' });
    assert.equal(clean.status, 0, `${scriptPath} must pass clean valid run: ${clean.stderr}`);
  }
  console.log(
    `stale-SHA & count-drift guard cases: ${(performance.now() - guardsStarted).toFixed(1)} ms`,
  );
} finally {
  rmSync(guardRepo, { recursive: true, force: true });
}

process.stdout.write('agent-runtime artifact contract tests: ok\n');
