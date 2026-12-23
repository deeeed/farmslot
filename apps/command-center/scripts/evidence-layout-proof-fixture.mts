// Seeds the private gateway of prove-evidence-layout.mjs before it boots: a feature run whose
// baseline recipe run sorts before its latest valid attempt, the same run without criterion links,
// and QA of a bug fix whose package retains its Before captures. Run in the gateway's environment.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { deflateSync } from 'node:zlib';

import { digestRecipeDocument, type Run, type RunOutput } from '@farmslot/protocol';

import { validateRecordedEvidencePackage } from '../../../packages/adapter-sdk/src/evidence.js';
import { deriveRecipeClaims } from '../../../packages/recipe-runner/src/evidence/claims.js';
import { retainRecipeComparisons } from '../../../packages/recipe-runner/src/evidence/comparisons.js';
import { readRecordedEvidencePackage } from '../../../packages/recipe-runner/src/evidence/read-package.js';
import { outputManifestDigest } from '../../../services/gateway/src/run-completion/output.js';
import { retainRunFixture } from '../../../services/gateway/src/run-engine/test-fixtures.js';
import {
  createRun,
  getRun,
  persistRunNow,
  updateRun,
} from '../../../services/gateway/src/runs/store.js';

const output = process.argv[2]!;
const root = path.dirname(output);
const createdAt = '2026-01-02T00:00:00.000Z';
const ATTEMPT = 'recipe-runs/20260102000000000-1';
const BASE = '1'.repeat(40);
const HEAD = '2'.repeat(40);

const CRITERIA = [
  { text: 'The balance row shows the new total.', proofMode: 'visual' },
  { text: 'The confirm button is enabled after a valid amount.', proofMode: 'visual' },
  { text: 'The receipt lists the fee.', proofMode: 'visual' },
  { text: 'The fee constant lives in one config file.', proofMode: 'review' },
  { text: 'Unit tests cover the rounding rule.', proofMode: 'review' },
] as const;

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** A phone-shaped image told apart by its color and by how far its bar is filled. */
function png(color: readonly [number, number, number], filled: number): Buffer {
  const [width, height] = [240, 420];
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      const bar = y > 180 && y < 240 && x > 20 && x < 220;
      const rgb = bar ? (x < 20 + 200 * filled ? [255, 255, 255] : [40, 40, 40]) : color;
      rows.set(rgb, y * (width * 3 + 1) + 1 + x * 3);
    }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

interface Shot {
  file: string;
  bytes: Buffer;
  /** Criterion and role the capture step recorded; absent on an untagged screenshot. */
  capture?: { ac: string; role: 'before' | 'after'; sourceCommit: string };
}

/** One checked recipe execution on disk, optionally retaining a baseline for comparison. */
async function writePackage(
  directory: string,
  recipeRunId: string,
  shots: Shot[],
  { status = 'pass', baseline }: { status?: 'pass' | 'fail'; baseline?: string } = {},
): Promise<void> {
  await mkdir(path.join(directory, 'screenshots'), { recursive: true });
  const declarations = CRITERIA.map(({ text, proofMode }, index) => ({
    id: `AC-${index + 1}`,
    claim: text,
    proofMode,
  }));
  const steps: Array<{ id: string; shot?: Shot; node: Record<string, unknown> }> = [
    { id: 'read', node: { action: 'state_read', intent: 'Read the screen' } },
    ...declarations
      .filter(({ proofMode }) => proofMode === 'visual')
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
      node: { action: 'screenshot', intent: `Capture ${path.basename(shot.file)}` },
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
        artifacts: [],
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

async function newTask(name: string): Promise<string> {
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
async function outputReviewRun(
  ticketOrPr: string,
  task: string,
  qaSource?: Run['qaSource'],
): Promise<string> {
  const artifactManifest = await inventory(task);
  const manifestDigest = outputManifestDigest(
    artifactManifest.filter((artifact) => artifact.path.startsWith('artifacts/')),
  );
  const reportPath = 'artifacts/report.md';
  const run = createRun(
    { flowType: qaSource ? 'qa' : 'dev', project: 'evidence-proof', ticketOrPr },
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

/** A feature run: a failed baseline, then an attempt with a still per visual criterion. */
async function featureRun(ticketOrPr: string, linked: boolean): Promise<string> {
  const task = await newTask(ticketOrPr.toLowerCase());
  const artifacts = path.join(task, 'artifacts');
  await writePackage(
    path.join(artifacts, 'recipe-baseline-run'),
    'baseline-attempt',
    [{ file: 'screenshots/baseline.png', bytes: png([120, 30, 30], 0.1) }],
    { status: 'fail' },
  );
  const shots = [1, 2, 3].map((ac) => ({
    file: `screenshots/ac${ac}-after.png`,
    bytes: png([20, 70 + 40 * ac, 90], ac / 3),
  }));
  await writePackage(path.join(artifacts, ATTEMPT), 'latest-attempt', shots);
  await writeFile(
    path.join(artifacts, 'evidence-manifest.json'),
    JSON.stringify({
      version: 1,
      standalone: shots.map(({ file }, index) => ({
        label: `Result ${index + 1}`,
        file: `${ATTEMPT}/${file}`,
        ...(linked ? { covers: [`AC-${index + 1}`] } : {}),
      })),
    }),
  );
  return outputReviewRun(ticketOrPr, task);
}

/** QA of a bug fix on frozen revisions, with the bug recorded on the base one. */
async function bugFixRun(ticketOrPr: string): Promise<string> {
  const task = await newTask(ticketOrPr.toLowerCase());
  const shot = (role: 'before' | 'after', ac: number): Shot => ({
    file: `screenshots/ac${ac}-${role}.png`,
    bytes: png(role === 'before' ? [150, 40, 40] : [30, 120, 60], role === 'before' ? 0.2 : 0.9),
    capture: { ac: `AC-${ac}`, role, sourceCommit: role === 'before' ? BASE : HEAD },
  });
  const baseline = path.join(root, `${ticketOrPr}-baseline`);
  await writePackage(baseline, 'before-fix', [shot('before', 1), shot('before', 2)]);
  const attempt = path.join(task, 'artifacts', ATTEMPT);
  await writePackage(attempt, 'after-fix', [shot('after', 1), shot('after', 2), shot('after', 3)], {
    baseline,
  });
  return outputReviewRun(ticketOrPr, task, { baseSha: BASE, headSha: HEAD });
}

await writeFile(
  output,
  JSON.stringify({
    feature: await featureRun('PROOF-FEATURE', true),
    unlinked: await featureRun('PROOF-UNLINKED', false),
    bugFix: await bugFixRun('PROOF-FIX'),
  }),
);
process.exit(0);
