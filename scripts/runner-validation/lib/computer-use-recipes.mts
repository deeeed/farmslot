// Runs one recipe the way a project would: the macos-app adapter, the default engine and the
// shared window recorder.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { createDefaultRecipeEngine, createMacosAppAdapter } from '@farmslot/adapter-sdk';
import {
  type ComputerUseEvidence,
  RECIPE_ACTION_MANIFEST_SCHEMA_URL,
  type RecipeActionManifestDocument,
  type RecipeArtifactManifestDocument,
  validateRecipeArtifactPackage,
  validateRecipeRecordingTimelineDocument,
} from '@farmslot/protocol';
import type { RecipeRunResult } from '@farmslot/recipe-runner';
import { COMPUTER_USE_EVIDENCE_FILE } from '@farmslot/recipe-runner/runtime/computer-use';

import type { ComputerUseStack } from './computer-use-stack.mjs';

const text = { type: 'string' };
const nodeAction = (description: string, properties: Record<string, object>, example: object) => ({
  description,
  schema: { type: 'object', properties, additionalProperties: false },
  examples: [{ intent: description, ...example, next: 'done' }],
});
const manifest: RecipeActionManifestDocument = {
  $schema: RECIPE_ACTION_MANIFEST_SCHEMA_URL,
  actions: {
    'app.lifecycle': nodeAction(
      'Open or close the app.',
      { command: text },
      { action: 'app.lifecycle', command: 'launch' },
    ),
    'ui.press': nodeAction(
      'Press one control.',
      { test_id: text },
      { action: 'ui.press', test_id: 'Two' },
    ),
    // `locked_input` is declared so that the transport, not this schema, has to refuse it.
    'ui.key_press': nodeAction(
      'Press one key.',
      { key: text, locked_input: { type: 'boolean' } },
      { action: 'ui.key_press', key: '2' },
    ),
    'ui.wait_for': nodeAction(
      'Wait for one element.',
      { test_id: text, timeout_ms: { type: 'number' } },
      { action: 'ui.wait_for', test_id: 'Two' },
    ),
    end: { description: 'Finish.', examples: [{ action: 'end', status: 'pass' }] },
  },
};

export interface AppRecipeRun {
  result: RecipeRunResult;
  artifactsDir: string;
  /** The errors in the run's own records. */
  detail: string;
  evidence?: ComputerUseEvidence;
  video: string;
}

const readJson = async <T,>(file: string) => JSON.parse(await readFile(file, 'utf8')) as T;

/** Run `nodes` in order on one app from slot A's checkout. */
export async function runAppRecipe(
  stack: ComputerUseStack,
  bundleId: string,
  name: string,
  nodes: Record<string, Record<string, unknown>>,
  options: { record?: boolean; onNode?: (id: string) => void } = {},
): Promise<AppRecipeRun> {
  const projectRoot = stack.repo('a');
  const artifactsDir = path.join(stack.evidence, name);
  const adapter = createMacosAppAdapter({
    id: 'canary-mac-app',
    bundleId,
    hints: { launch: 'run', relaunch: 'run', runtimeProbeRecovery: () => 'run the canary again' },
    actions: { manifestPath: () => path.join(projectRoot, 'actions.json') },
    harness: {
      install: { entry: 'install.mjs', fallback: 'install.mjs', node: true },
      cleanup: { entry: 'cleanup.mjs', fallback: 'cleanup.mjs', node: true },
      verify: () => ({ error: 'the canary installs nothing' }),
    },
  });
  const engine = createDefaultRecipeEngine({
    runtime: adapter,
    defaultSource: { kind: 'operator', trust: 'trusted' },
    runtimeSource: { kind: 'bundled', trust: 'trusted', name: adapter.id },
    catalog: {
      bundledLibrary: { name: 'canary', root: projectRoot, actionNamespace: 'canary' },
      resolveActionManifest: async () => ({ manifest, actionSources: new Map() }),
      validateManifest: async () => undefined,
      actionCapabilities: () => [],
    },
  });
  const runner = await engine.createRunner(adapter.id, manifest, {
    actionSources: new Map(),
    trustTaskActions: false,
    autoHud: false,
    quietStdout: true,
    onActionEvent: ({ nodeId, status }) => {
      if (status === 'running') options.onNode?.(nodeId);
    },
  });
  const ids = Object.keys(nodes);
  const result = await runner.run({
    recipeDocument: {
      $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
      title: `Computer-use canary: ${name}`,
      workflow: {
        entry: ids[0],
        nodes: {
          ...Object.fromEntries(
            ids.map((id, index) => [
              id,
              { intent: `Canary step ${id}`, ...nodes[id], next: ids[index + 1] ?? 'done' },
            ]),
          ),
          done: { action: 'end', status: 'pass' },
        },
      },
    },
    projectRoot,
    artifactsDir,
    recordVideo: options.record ? 'full-run' : 'off',
    ...(options.record ? {} : { recordingReason: 'Only the sum is recorded.' }),
  });
  const files = await readdir(artifactsDir, { recursive: true });
  // Every error message the run recorded, whichever file holds it.
  const records = [result.tracePath, result.summaryPath].map((file) => readFile(file, 'utf8'));
  const errors = (await Promise.all(records)).join('\n').match(/"(?:error|message)": ".*"/g) ?? [];
  return {
    result,
    artifactsDir,
    detail: [...new Set(errors)].join('\n'),
    ...(files.includes(COMPUTER_USE_EVIDENCE_FILE)
      ? { evidence: await readJson(path.join(artifactsDir, COMPUTER_USE_EVIDENCE_FILE)) }
      : {}),
    video: files.find((file) => file.endsWith('.mp4')) ?? '',
  };
}

/** The recorded run is a valid package: playable video, timeline and a manifest entry for each. */
export async function validatePackage(run: AppRecipeRun): Promise<void> {
  const { artifactsDir, result } = run;
  const files = await readdir(artifactsDir, { recursive: true });
  const artifactManifest = await readJson<RecipeArtifactManifestDocument>(
    result.artifactManifestPath,
  );
  const listed = new Set(artifactManifest.artifacts.map((entry) => entry.path));
  const timeline = files.find((file) => file.endsWith('timeline.json'));
  assert(run.video, 'the run has a video');
  assert(timeline, 'the run has a recording timeline');
  for (const file of [run.video, timeline, COMPUTER_USE_EVIDENCE_FILE])
    assert(listed.has(file), `${file} is in the artifact manifest`);
  const checked = validateRecipeRecordingTimelineDocument(
    await readJson(path.join(artifactsDir, timeline)),
  );
  assert.equal(checked.status, 'valid', JSON.stringify(checked.findings));
  const { probeVideoTiming } =
    await import('../../../packages/recipe-runner/src/recording/timeline.js');
  const timing = await probeVideoTiming(path.join(artifactsDir, run.video), {
    startedAtUnixMs: 0,
    stoppedAtUnixMs: Date.now(),
  });
  assert(timing.framesMs.length > 1, 'the video has frames');
  const packaged = validateRecipeArtifactPackage({
    recipe: await readJson(result.recipePath),
    recipeResolution: await readJson(path.join(artifactsDir, 'recipe-resolution.json')),
    trace: await readJson(result.tracePath),
    summary: await readJson(result.summaryPath),
    manifest: artifactManifest,
    artifactPaths: files,
  });
  assert.notEqual(packaged.status, 'invalid', JSON.stringify(packaged.findings));
}
