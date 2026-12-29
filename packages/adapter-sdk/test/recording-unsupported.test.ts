import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  RECIPE_ACTION_MANIFEST_SCHEMA_URL,
  type RecipeActionManifestDocument,
} from '@farmslot/protocol';

import {
  ADAPTER_SDK_VERSION,
  type AdapterRecording,
  createDefaultRecipeEngine,
  type ProjectRuntime,
} from '../src/index.js';

const press = { action: 'ui.press', intent: 'Open the market', selector: '#open', next: 'done' };
const end = { action: 'end', status: 'pass' };
const manifest: RecipeActionManifestDocument = {
  $schema: RECIPE_ACTION_MANIFEST_SCHEMA_URL,
  actions: {
    end: { description: 'Finish.', examples: [end] },
    'ui.press': {
      description: 'Tap the app.',
      schema: {
        type: 'object',
        properties: { selector: { type: 'string' } },
        additionalProperties: false,
      },
      examples: [press],
    },
  },
};

async function runWith(t: test.TestContext, recording: AdapterRecording, recordVideo?: 'full-run') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sdk-unsupported-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime: ProjectRuntime = {
    id: 'phone',
    sdkVersion: ADAPTER_SDK_VERSION,
    headless: false,
    recording,
    resolveSlotPorts() {},
    runtimeStatus: async () => ({ decision: 'ready', reasons: [] }),
    devServer: {
      label: 'none',
      describe: () => 'none',
      stop: () => ({ kind: 'stopped', status: 0, summary: 'none' }),
    },
    logSources: () => [],
    appLogSource: () => null,
    hints: { launch: 'run', relaunch: 'run', runtimeProbeRecovery: () => 'check provider' },
    actions: {
      manifestPath: () => path.join(root, 'manifest.json'),
      ui: () => ({ base: { execute: async () => ({ pressed: true }) } }),
      semantic: [],
      cdpTarget: { transport: 'none', probePath: '' },
    },
    harness: {
      install: { entry: 'install.mjs', fallback: 'install.mjs', node: true },
      cleanup: { entry: 'cleanup.mjs', fallback: 'cleanup.mjs', node: true },
      verify: () => ({ error: 'unsupported' }),
    },
    runtimeContext: { forbiddenFields: [] },
    launch: async () => 0,
  };
  const engine = createDefaultRecipeEngine({
    runtime,
    defaultSource: { kind: 'operator', trust: 'trusted' },
    runtimeSource: { kind: 'bundled', trust: 'trusted', name: 'phone' },
    catalog: {
      bundledLibrary: { name: 'example', root, actionNamespace: 'example' },
      resolveActionManifest: async () => ({ manifest, actionSources: new Map() }),
      validateManifest: async () => undefined,
      actionCapabilities: () => [],
    },
  });
  const runner = await engine.createRunner('phone', manifest, {
    actionSources: new Map(),
    trustTaskActions: false,
    autoHud: false,
    quietStdout: true,
  });
  return runner.run({
    recipeDocument: {
      $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
      title: 'Open a market',
      workflow: { entry: 'open', nodes: { open: press, done: end } },
    },
    projectRoot: root,
    artifactsDir: path.join(root, 'artifacts'),
    ...(recordVideo ? { recordVideo } : {}),
  });
}

const unsupportedReason = 'Physical iOS video capture is not supported.';
const target = async (): Promise<never> => {
  throw new Error('The recording target was resolved.');
};

test('a provider that cannot record runs UI recipes without video', async (t) => {
  // A recorder factory shared with recordable targets may refuse this one.
  const recording: AdapterRecording = {
    target,
    unsupportedReason,
    async videoRecorder() {
      throw new Error('The recorder factory was called.');
    },
  };
  const result = await runWith(t, recording);
  assert.equal(result.status, 'pass');
  assert.deepEqual(result.claims.recording, {
    status: 'not-required',
    reason: unsupportedReason,
    segments: [],
  });
  await assert.rejects(
    runWith(t, recording, 'full-run'),
    /cannot record it: Physical iOS video capture is not supported\./u,
  );
});

test('a provider without an unsupported reason still records UI recipes', async (t) => {
  const result = await runWith(t, {
    target,
    videoRecorder: async () => ({ name: 'fixture', start: target }),
  });
  assert.equal(result.status, 'fail');
  assert.equal(result.claims.recording.status, 'failed');
});
