// Recorded evidence for a private gateway's seed: checked recipe packages on disk, and the finished
// run that holds them at its output review. Every passing package goes through the real validator.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { digestRecipeDocument, type Run, type RunOutput } from '@farmslot/protocol';

import { validateRecordedEvidencePackage } from '../../../../packages/adapter-sdk/src/evidence.js';
import { deriveRecipeClaims } from '../../../../packages/recipe-runner/src/evidence/claims.js';
import { retainRecipeComparisons } from '../../../../packages/recipe-runner/src/evidence/comparisons.js';
import { readRecordedEvidencePackage } from '../../../../packages/recipe-runner/src/evidence/read-package.js';
import { outputManifestDigest } from '../../../../services/gateway/src/run-completion/output.js';
import { retainRunFixture } from '../../../../services/gateway/src/run-engine/test-fixtures.js';
import {
  createRun,
  getRun,
  persistRunNow,
  updateRun,
} from '../../../../services/gateway/src/runs/store.js';

const createdAt = new Date().toISOString();
export const ATTEMPT = 'recipe-runs/20260102000000000-1';

export interface Criterion {
  text: string;
  proofMode: 'visual' | 'state' | 'review';
}

export interface Shot {
  file: string;
  bytes: Buffer;
  /** Criterion and role the capture step recorded; absent on an untagged screenshot. */
  capture?: { ac: string; role: 'before' | 'after'; sourceCommit: string };
  /** What the step shows. With it, the manifest records the step's HUD facts for the screenshot. */
  intent?: string;
  /** The criterion this still is evidence for, in its review. */
  attachedTo?: string;
}

/** One checked recipe execution on disk, optionally retaining a baseline for comparison. */
export async function writePackage(
  criteria: readonly Criterion[],
  directory: string,
  recipeRunId: string,
  shots: Shot[],
  { status = 'pass', baseline }: { status?: 'pass' | 'fail'; baseline?: string } = {},
): Promise<void> {
  await mkdir(path.join(directory, 'screenshots'), { recursive: true });
  const declarations = criteria.map(({ text, proofMode }, index) => ({
    id: `AC-${index + 1}`,
    claim: text,
    proofMode,
  }));
  const steps: Array<{ id: string; shot?: Shot; node: Record<string, unknown> }> = [
    { id: 'read', node: { action: 'state_read', intent: 'Read the screen' } },
    ...declarations
      .filter(({ proofMode }) => proofMode !== 'review')
      .map(({ id, claim }) => ({
        id: `assert-${id}`,
        node: {
          action: 'assert_output',
          source: 'read',
          assert: { path: '$.ready', operator: 'eq', value: true },
          proves: [id],
          intent: claim,
        },
      })),
    ...shots.map((shot, index) => ({
      id: `shot-${index + 1}`,
      shot,
      node: {
        action: shot.attachedTo ? 'index_artifacts' : 'screenshot',
        intent: shot.intent ?? `Capture ${path.basename(shot.file)}`,
        ...(shot.attachedTo ? { proves: [shot.attachedTo] } : {}),
      },
    })),
    { id: 'done', node: { action: 'end', status } },
  ];
  const workflowNodes = Object.fromEntries(
    steps.map(({ id, node }, index) => [
      id,
      { ...node, ...(steps[index + 1] ? { next: steps[index + 1]!.id } : {}) },
    ]),
  );
  const recipe = {
    $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
    title: 'Evidence layout fixture',
    proofTargets: declarations,
    workflow: { entry: 'read', nodes: workflowNodes },
  };
  const trace = steps.map(({ id, node }) => ({
    nodeId: id,
    action: String(node.action),
    ...(typeof node.intent === 'string' ? { intent: node.intent } : {}),
    ...(id === 'done' ? { status } : {}),
    ...(id === 'read' || id.startsWith('assert-') ? { output: { ready: true } } : {}),
    ...(id.startsWith('assert-') ? { assertion: { passed: status === 'pass' } } : {}),
    ok: status === 'pass',
    startedAt: createdAt,
    endedAt: createdAt,
    durationMs: 0,
  }));
  const comparisons = baseline
    ? (await retainRecipeComparisons([baseline], directory, recipeRunId, 64 * 1024 * 1024))
        .references
    : [];
  const dependencies = comparisons.length ? { comparisonDependencies: comparisons } : {};
  const invocation = {
    version: 1,
    recipeDigest: digestRecipeDocument(recipe),
    recipeRunId,
    startedAt: createdAt,
    params: {},
    redactedPaths: [],
    ...dependencies,
  };
  const documents = {
    'recipe.json': recipe,
    'recipe-invocation.json': invocation,
    'acceptance-status.json': {
      schemaVersion: 2,
      recipeRunId,
      criteria: deriveRecipeClaims({
        recipeRunId,
        declarations,
        nodes: new Map(Object.entries(workflowNodes)),
        trace,
        artifacts: steps.flatMap(({ id, shot }) =>
          shot?.attachedTo ? [{ path: shot.file, type: 'screenshot', nodeId: id }] : [],
        ),
        segments: [],
        timelines: new Map(),
      }),
      recording: { status: 'not-required', segments: [] },
    },
    'recipe-resolution.json': {
      schema_version: 1,
      root: { ref: '$root', digest: digestRecipeDocument(recipe) },
      dependencies: [],
      edges: [],
    },
    'trace.json': { entries: trace },
    'summary.json': {
      recipeRunId,
      status,
      total: trace.length,
      passed: status === 'pass' ? trace.length : 0,
      failed: status === 'pass' ? 0 : trace.length,
      cause_counts: { subject: 0, harness: 0, environment: 0, unknown: 0 },
      invocationDigest: digestRecipeDocument(invocation),
    },
    'artifact-manifest.json': {
      version: 1,
      runStatus: status,
      ...dependencies,
      artifacts: [
        { path: 'recipe.json', type: 'recipe' },
        { path: 'trace.json', type: 'trace' },
        { path: 'summary.json', type: 'summary' },
        { path: 'acceptance-status.json', type: 'json' },
        ...steps.flatMap(({ id, shot }, traceIndex) =>
          !shot
            ? []
            : [
                {
                  path: shot.file,
                  type: 'screenshot',
                  label: path.basename(shot.file, '.png'),
                  ...(shot.attachedTo ? { nodeId: id } : {}),
                  ...(shot.intent
                    ? {
                        hud: {
                          traceIndex,
                          stepIndex: traceIndex + 1,
                          stepTotal: steps.length,
                          nodeId: id,
                          intent: shot.intent,
                          ok: true,
                          durationMs: 1_240,
                          ...(shot.capture ? { criteria: [shot.capture.ac] } : {}),
                        },
                      }
                    : {}),
                  ...(shot.capture
                    ? {
                        capture: {
                          ...shot.capture,
                          recipeRunId,
                          nodeId: id,
                          traceIndex,
                          sourceDirty: false,
                        },
                      }
                    : {}),
                },
              ],
        ),
      ],
    },
  };
  for (const { file, bytes } of shots) await writeFile(path.join(directory, file), bytes);
  for (const [file, value] of Object.entries(documents))
    await writeFile(path.join(directory, file), JSON.stringify(value));
  const { input } = await readRecordedEvidencePackage(directory);
  const validation = validateRecordedEvidencePackage(input);
  if (status === 'pass')
    assert.equal(validation.status, 'valid', JSON.stringify(validation.findings, null, 1));
}

/** Every task file with its digest, as output capture records it. */
async function inventory(task: string): Promise<RunOutput['artifactManifest']> {
  const files = await readdir(task, { recursive: true, withFileTypes: true });
  return Promise.all(
    files
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const file = path.join(entry.parentPath, entry.name);
        const sha256 = createHash('sha256')
          .update(await readFile(file))
          .digest('hex');
        const purpose = file.endsWith('.png') ? 'screenshot' : 'evidence';
        return { path: path.relative(task, file), purpose, sha256 };
      }),
  );
}

export async function newTask(root: string, name: string): Promise<string> {
  const task = await mkdtemp(path.join(root, `${name}-`));
  await mkdir(path.join(task, 'artifacts'));
  await writeFile(path.join(task, 'TASK.md'), '# Evidence layout proof\n');
  await writeFile(path.join(task, 'artifacts/report.md'), '# Report\n\nFixture run output.\n');
  await writeFile(
    path.join(task, 'artifacts/latest-valid-recipe-run.json'),
    JSON.stringify({ version: 1, relativeArtifactRoot: ATTEMPT }),
  );
  return task;
}

/** A finished run awaiting its output review, over everything its task holds. */
export async function outputReviewRun(
  ticketOrPr: string,
  task: string,
  { project = 'evidence-proof', qaSource }: { project?: string; qaSource?: Run['qaSource'] } = {},
): Promise<string> {
  const artifactManifest = await inventory(task);
  const manifestDigest = outputManifestDigest(
    artifactManifest.filter((artifact) => artifact.path.startsWith('artifacts/')),
  );
  const reportPath = 'artifacts/report.md';
  const run = createRun(
    { flowType: qaSource ? 'qa' : 'dev', project, ticketOrPr },
    qaSource && {
      reviewQa: {
        flowType: 'qa',
        contract: { version: 1 },
        qa: {
          profile: { id: 'changes', title: 'Changes', template_id: 'validation/shared' },
          inputs: {},
        },
      },
    },
  );
  updateRun(run.id, {
    status: 'reviewing',
    qaSource,
    taskFile: path.join(task, 'TASK.md'),
    recordedEvidenceContractVersion: 1,
    output: {
      capturedAt: createdAt,
      workerFinished: true,
      artifactManifest,
      manifestDigest,
      reportPath,
    },
    decisions: [
      {
        id: `${ticketOrPr}-output`,
        type: 'engine_output_review',
        title: 'Review run output',
        description: 'Review the retained run output.',
        createdAt,
        actions: [],
        payload: { kind: 'output-review', manifestDigest, reportPath },
      },
    ],
  });
  await retainRunFixture(getRun(run.id)!);
  await persistRunNow(getRun(run.id)!, 'evidence layout proof seed');
  return run.id;
}
