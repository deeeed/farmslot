import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';

import {
  digestRecipeDocument,
  OFFICIAL_RECIPE_ACTIONS,
  RECIPE_ACTION_MANIFEST_SCHEMA_URL,
  type RecipeActionCatalogEntry,
  type RecipeActionManifestDocument,
  validateRecipeArtifactPackage,
} from '@farmslot/protocol';

import { createStandardCoreAdapters } from '../src/adapters/core.js';
import {
  createStandardUiAdapters,
  normalizeUiTransportResult,
  STANDARD_UI_ACTIONS,
  type UiActionTransport,
} from '../src/adapters/ui.js';
import { runRecipeRunnerCli } from '../src/cli/index.js';
import { parseRecipeParamAssignments, validateRecipeCliInput } from '../src/cli/support.js';
import { readJsonFile, writeJsonFile } from '../src/core/json.js';
import { writeFileWithinRoot } from '../src/core/path.js';
import { cleanupAbortedRunVideoRecording } from '../src/core/recording-cleanup.js';
import {
  createRecipeRunner as createRawRecipeRunner,
  defineActionHandler,
} from '../src/core/runner.js';
import type { VideoRecorder, VideoRecorderStartRequest } from '../src/core/types.js';
import { createCaptureHelperVideoRecorder } from '../src/recording/capture-helper.js';
import { extensionIdFromTarget } from '../src/runtime/browser-extension.js';
import { CdpWebPage, createCdpWebUiTransport } from '../src/runtime/cdp.js';
import {
  createReactNativeBridgeUiTransport,
  type ReactNativeBridgeCommand,
} from '../src/runtime/react-native-bridge.js';
import { RECIPE_RUNNER_VERSION } from '../src/version.js';

const officialActions = new Set<string>(OFFICIAL_RECIPE_ACTIONS);

const stringParam = { type: 'string' } as const;
const numberParam = { type: 'number' } as const;
const openObjectParam = { type: 'object', additionalProperties: true } as const;
const objectArrayParam = {
  type: 'array',
  items: { type: ['string', 'object'], additionalProperties: true },
} as const;

const testActionProperties: Record<string, Record<string, unknown>> = {
  command: { cmd: stringParam },
  assert_file: { path: stringParam },
  assert_json: { path: stringParam, assert: openObjectParam },
  assert_output: { source: stringParam, stream: stringParam, contains: stringParam },
  watch_logs: {
    path: stringParam,
    contains: stringParam,
    scope: stringParam,
    timeout_ms: { type: 'integer', minimum: 0 },
  },
  index_artifacts: { artifacts: objectArrayParam },
  wait: { ms: numberParam },
  switch: { value: stringParam, equals: stringParam },
  'ui.press': { note: stringParam, selector: stringParam },
  'ui.scroll': { detail: stringParam, test_id: stringParam, delta_y: numberParam },
  'app.hud': { text: stringParam },
  'demo.consume': { count: numberParam },
  'example.route': { source: openObjectParam },
};

function testActionSchema(action: string): Record<string, unknown> {
  return {
    type: 'object',
    properties: testActionProperties[action] ?? {},
    additionalProperties: false,
  };
}

function testAction(
  action: string,
  overrides: Partial<RecipeActionCatalogEntry> = {},
): RecipeActionCatalogEntry {
  return {
    description: `Test ${action}.`,
    ...(action === 'call' || action === 'end' ? {} : { schema: testActionSchema(action) }),
    ...(!officialActions.has(action) ? { execution_capabilities: [] } : {}),
    examples:
      action === 'end'
        ? [{ action, status: 'pass' }]
        : action === 'call'
          ? [
              {
                action,
                intent: 'Reuse the requested test recipe.',
                ref: 'test.child',
                params: {},
                next: 'done',
              },
            ]
          : [{ action, intent: 'Confirm the requested test state.', next: 'done' }],
    ...overrides,
  };
}

function withTestSchemas(manifest: RecipeActionManifestDocument): RecipeActionManifestDocument {
  return {
    ...manifest,
    actions: Object.fromEntries(
      Object.entries(manifest.actions).map(([action, entry]) => [
        action,
        {
          description: entry.description ?? `Test ${action}.`,
          ...entry,
          ...(action === 'call' || action === 'end'
            ? {}
            : {
                schema: entry.schema ?? testActionSchema(action),
              }),
          examples:
            entry.examples.length > 0
              ? entry.examples
              : action === 'end'
                ? [{ action, status: 'pass' }]
                : action === 'call'
                  ? [
                      {
                        action,
                        intent: 'Reuse the requested test recipe.',
                        ref: 'test.child',
                        params: {},
                        next: 'done',
                      },
                    ]
                  : [
                      {
                        action,
                        intent: 'Confirm the requested test state.',
                        next: 'done',
                      },
                    ],
          ...(action === 'switch' && !entry.result_cases ? { result_cases: ['match'] } : {}),
        },
      ]),
    ),
  };
}

function testManifest(actions: readonly string[]): RecipeActionManifestDocument {
  return withTestSchemas({
    $schema: RECIPE_ACTION_MANIFEST_SCHEMA_URL,
    actions: Object.fromEntries(actions.map((action) => [action, testAction(action)])),
  });
}

const coreActionManifest: RecipeActionManifestDocument = testManifest([
  'end',
  'wait',
  'command',
  'assert_file',
  'assert_json',
  'assert_exit_code',
  'assert_output',
  'state_read',
  'watch_logs',
  'index_artifacts',
  'call',
  'switch',
  'manual',
]);

test('tracked core action manifests match the bundled adapter contract', async () => {
  const repoRoot = path.resolve(import.meta.dirname, '../../..');
  const manifestPaths = [
    'apps/companion/scripts/agentic/recipe/action-manifest.json',
    'docs/examples/recipes/example-browser-v1.action-manifest.json',
    'docs/examples/recipes/example-mobile-v1.action-manifest.json',
    'docs/examples/recipes/farmslot-v1.action-manifest.json',
    'packages/adapter-rn/templates/scripts/agentic/recipe/action-manifest.json',
    'packages/adapter-rn/templates/scripts/agentic/recipe/action-manifest.with-bridge.json',
  ];
  const adapters = new Map(
    createStandardCoreAdapters().map((adapter) => [adapter.action, adapter] as const),
  );
  const expectedSchema = new Map<string, { properties: string[]; required: string[] }>([
    [
      'command',
      {
        properties: ['allow_failure', 'cmd', 'cwd', 'timeout_ms'],
        required: ['cmd'],
      },
    ],
    [
      'assert_json',
      {
        properties: ['assert', 'path'],
        required: ['path', 'assert'],
      },
    ],
    [
      'assert_output',
      {
        properties: ['assert', 'contains', 'match', 'source', 'stream'],
        required: ['source'],
      },
    ],
    [
      'state_read',
      {
        properties: ['path', 'source'],
        required: ['source'],
      },
    ],
    [
      'watch_logs',
      {
        properties: ['contains', 'path', 'scope', 'timeout_ms'],
        required: ['path'],
      },
    ],
    [
      'index_artifacts',
      {
        properties: ['artifacts'],
        required: ['artifacts'],
      },
    ],
    [
      'wait',
      {
        properties: ['duration_ms'],
        required: ['duration_ms'],
      },
    ],
    [
      'switch',
      {
        properties: ['equals', 'value'],
        required: ['value', 'equals'],
      },
    ],
  ]);
  const projectRoot = await createTempRoot();
  const artifactsDir = path.join(projectRoot, 'run-artifacts');
  const outputs = new Map<string, unknown>([
    ['command', { exitCode: 0, stdout: 'ready\n', stderr: '' }],
  ]);

  try {
    await mkdir(path.join(projectRoot, 'artifacts'), { recursive: true });
    await mkdir(path.join(projectRoot, 'logs'), { recursive: true });
    await mkdir(path.join(projectRoot, 'reports'), { recursive: true });
    await mkdir(artifactsDir, { recursive: true });
    await writeFile(
      path.join(projectRoot, 'artifacts/example.json'),
      JSON.stringify({ status: 'ready' }),
    );
    await writeFile(path.join(projectRoot, 'logs/example.log'), 'ready\n');
    await writeFile(path.join(projectRoot, 'reports/example.json'), '{}\n');

    for (const relativePath of manifestPaths) {
      const manifest = JSON.parse(
        await readFile(path.join(repoRoot, relativePath), 'utf-8'),
      ) as RecipeActionManifestDocument;
      const context = {
        nodeId: 'example',
        recipe: {},
        projectRoot,
        artifactsDir,
        env: {},
        outputs,
        getOutput: (nodeId: string) => outputs.get(nodeId),
        resolveProjectPath: (relativePath: string) => path.join(projectRoot, relativePath),
        resolveArtifactPath: (relativePath: string) =>
          path.join(projectRoot, 'artifacts', relativePath),
        getRunFileOffset: () => undefined,
        registerArtifact: () => undefined,
        logger: { info() {}, warn() {}, error() {} },
      };
      for (const [action, entry] of Object.entries(manifest.actions)) {
        const adapter = adapters.get(action);
        if (!adapter) continue;
        const expected = expectedSchema.get(action);
        assert.ok(expected, `Missing test schema contract for ${action}`);
        assert.deepEqual(
          Object.keys(entry.schema?.properties as Record<string, unknown>).sort(),
          expected.properties,
          `${relativePath}: ${action} properties`,
        );
        assert.deepEqual(
          entry.schema?.required,
          expected.required,
          `${relativePath}: ${action} required`,
        );
        for (const example of entry.examples) {
          await adapter.execute(example, context);
        }
      }
    }
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

function createRecipeRunner(options: Parameters<typeof createRawRecipeRunner>[0]) {
  const runner = createRawRecipeRunner({
    ...options,
    actionManifest: withTestSchemas(options.actionManifest),
    adapters: options.adapters.map((adapter) => ({
      ...adapter,
      source: adapter.source ?? {
        kind: 'bundled',
        trust: 'trusted',
        name: 'recipe harness test',
      },
    })),
    defaultSource: { kind: 'operator', trust: 'trusted', name: 'recipe harness test' },
  });
  // Transport-only cases do not start a real recorder. Dedicated fixtures test auto capture.
  const isolated = (request: Parameters<typeof runner.run>[0]) => ({
    ...request,
    recordVideo: request.recordVideo ?? false,
    recordingReason:
      request.recordingReason ?? 'Transport isolation; dedicated fixtures qualify capture.',
  });
  return {
    run: (request: Parameters<typeof runner.run>[0]) => runner.run(isolated(request)),
    preflight: (request: Parameters<typeof runner.preflight>[0]) =>
      runner.preflight(isolated(request)),
  };
}

async function createTempRoot(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), 'farmslot-recipe-runner-'));
}

async function waitForFile(filePath: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await readFile(filePath);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function listRelativeFiles(root: string): Promise<string[]> {
  const output: string[] = [];
  async function visit(relativeDir: string): Promise<void> {
    const entries = await readdir(path.join(root, relativeDir), { withFileTypes: true });
    for (const entry of entries) {
      const relativePath = path.join(relativeDir, entry.name);
      if (entry.isDirectory()) {
        await visit(relativePath);
      } else if (entry.isFile()) {
        output.push(relativePath.split(path.sep).join('/'));
      }
    }
  }
  await visit('');
  return output.sort();
}

function recipeDocument(
  nodes: Record<string, Record<string, unknown>>,
  options: {
    entry?: string;
    teardown?: string;
    description?: string;
    paramsSchema?: Record<string, unknown>;
  } = {},
): Record<string, unknown> {
  return {
    $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
    description: options.description ?? 'Exercises the Recipe v1 runtime contract.',
    ...(options.paramsSchema ? { paramsSchema: options.paramsSchema } : {}),
    workflow: {
      entry: options.entry ?? Object.keys(nodes)[0],
      nodes,
      ...(options.teardown ? { teardown: options.teardown } : {}),
    },
  };
}

test('CLI parameter parsing preserves prototype-sensitive keys for loud schema validation', () => {
  const params = parseRecipeParamAssignments(['__proto__={"polluted":true}']);
  assert.deepEqual(Object.keys(params), ['__proto__']);
  assert.equal(Object.hasOwn(params, '__proto__'), true);
  assert.equal(Object.getPrototypeOf(params), Object.prototype);
});

async function captureConsole(
  method: 'log' | 'error',
  callback: () => Promise<void>,
): Promise<string> {
  const original = console[method];
  const lines: string[] = [];
  console[method] = (...values: unknown[]) => {
    lines.push(values.map((value) => String(value)).join(' '));
  };
  try {
    await callback();
  } finally {
    console[method] = original;
  }
  return lines.join('\n');
}

async function captureConsoleLog(callback: () => Promise<void>): Promise<string> {
  return captureConsole('log', callback);
}

async function captureConsoleError(callback: () => Promise<void>): Promise<string> {
  return captureConsole('error', callback);
}

function createSmokeRecipe(): unknown {
  return {
    $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
    title: 'Recipe harness smoke',
    description: 'Runs a command, asserts outputs, and publishes artifacts.',
    workflow: {
      entry: 'run-smoke',
      nodes: {
        'run-smoke': {
          action: 'command',
          intent: 'Run the smoke command and create report artifacts',
          cmd: "node -e \"const fs=require('fs'); fs.mkdirSync('reports',{recursive:true}); fs.mkdirSync('logs',{recursive:true}); fs.writeFileSync('reports/api-smoke.json', JSON.stringify({failed:0,message:'ok'})); fs.writeFileSync('logs/api-smoke.log','ok log'); console.log('SMOKE_OK')\"",
          next: 'assert-report',
        },
        'assert-report': {
          action: 'assert_json',
          intent: 'Verify the smoke report has no failed checks',
          path: 'reports/api-smoke.json',
          assert: { path: '$.failed', operator: 'eq', value: 0 },
          next: 'assert-output',
        },
        'assert-output': {
          action: 'assert_output',
          intent: 'Confirm the smoke command printed its success marker',
          source: 'run-smoke',
          stream: 'stdout',
          contains: 'SMOKE_OK',
          next: 'index-artifacts',
        },
        'index-artifacts': {
          action: 'index_artifacts',
          intent: 'Publish the smoke report and log artifacts for review',
          artifacts: [
            {
              path: 'reports/api-smoke.json',
              type: 'json',
              proofTarget: 'api smoke',
              covers: ['report'],
            },
            { path: 'logs/api-smoke.log', type: 'log', category: 'debug' },
          ],
          next: 'done',
        },
        done: { action: 'end', status: 'pass' },
      },
    },
  };
}

function createSingleActionRecipe(node: Record<string, unknown>): unknown {
  return {
    $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
    title: 'Single action security check',
    description: 'Exercises one adapter through the real runner.',
    workflow: {
      entry: 'check',
      nodes: {
        check: { ...node, intent: 'Exercise the selected adapter', next: 'done' },
        done: { action: 'end', status: 'pass' },
      },
    },
  };
}

test('runs a backend/headless recipe and writes a v1 artifact package', async () => {
  const tempRoot = await createTempRoot();
  try {
    const recipe = createSmokeRecipe();
    const recipePath = path.join(tempRoot, 'recipe.json');
    const artifactsDir = path.join(tempRoot, 'artifacts');
    await writeJsonFile(recipePath, recipe);

    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    });
    const result = await runner.run({ recipePath, artifactsDir, projectRoot: tempRoot });

    assert.equal(result.status, 'pass');
    for (const requiredPath of [
      'recipe.json',
      'recipe-resolution.json',
      'summary.json',
      'trace.json',
      'artifact-manifest.json',
    ]) {
      assert.ok((await listRelativeFiles(artifactsDir)).includes(requiredPath), requiredPath);
    }

    const copiedRecipe = await readJsonFile(path.join(artifactsDir, 'recipe.json'));
    const summary = await readJsonFile(path.join(artifactsDir, 'summary.json'));
    const trace = await readJsonFile(path.join(artifactsDir, 'trace.json'));
    const manifest = await readJsonFile(path.join(artifactsDir, 'artifact-manifest.json'));
    const recipeResolution = await readJsonFile(path.join(artifactsDir, 'recipe-resolution.json'));
    assert.equal(
      (manifest as { artifacts?: Array<{ type?: string }> }).artifacts?.some(
        (artifact) => artifact.type === 'video',
      ),
      false,
    );
    assert.deepEqual(copiedRecipe, recipe);
    assert.match(await readFile(path.join(artifactsDir, 'logs/api-smoke.log'), 'utf-8'), /ok log/);
    assert.ok(Array.isArray(trace));
    assert.equal(
      (trace as Array<{ intent?: string }>)[0]?.intent,
      'Run the smoke command and create report artifacts',
    );
    assert.equal((summary as { status?: string }).status, 'pass');
    assert.equal(
      (summary as { harness?: { version?: string } }).harness?.version,
      RECIPE_RUNNER_VERSION,
    );

    const packageResult = validateRecipeArtifactPackage({
      recipe,
      trace,
      summary,
      manifest,
      recipeResolution,
      artifactPaths: await listRelativeFiles(artifactsDir),
    });
    assert.equal(packageResult.status, 'valid', JSON.stringify(packageResult.findings));
    assert.deepEqual(packageResult.findings, []);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('retains resolved parameterized intents in a valid real-run package', async () => {
  const tempRoot = await createTempRoot();
  try {
    const recipe = recipeDocument(
      {
        inspect: {
          action: 'command',
          intent: 'Inspect {{params.market}} state for reviewer confirmation.',
          cmd: 'pwd',
          next: 'done',
        },
        done: { action: 'end', status: 'pass' },
      },
      {
        paramsSchema: {
          type: 'object',
          properties: { market: { type: 'string' } },
          required: ['market'],
          additionalProperties: false,
        },
      },
    );
    const artifactsDir = path.join(tempRoot, 'artifacts');
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    });

    const result = await runner.run({
      recipeDocument: recipe,
      artifactsDir,
      projectRoot: tempRoot,
      params: { market: 'ETH' },
    });
    const trace = await readJsonFile(path.join(artifactsDir, 'trace.json'));

    assert.equal(result.status, 'pass');
    assert.equal(
      (trace as Array<{ intent?: string }>)[0]?.intent,
      'Inspect ETH state for reviewer confirmation.',
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('rejects a shell-injected recipe parameter before executing its command', async () => {
  const tempRoot = await createTempRoot();
  try {
    const recipe = recipeDocument(
      {
        inspect: {
          action: 'command',
          intent: 'Check the chosen slot.',
          cmd: 'touch {{params.slot_id}}',
          next: 'done',
        },
        done: { action: 'end', status: 'pass' },
      },
      {
        paramsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['slot_id'],
          properties: { slot_id: { type: 'string', pattern: '^[A-Za-z0-9_-]+$(?![\\s\\S])' } },
        },
      },
    );
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    });
    await assert.rejects(
      runner.run({
        recipeDocument: recipe,
        artifactsDir: path.join(tempRoot, 'artifacts'),
        projectRoot: tempRoot,
        params: { slot_id: 'mini-mm-2; touch injected' },
      }),
      (error: unknown) =>
        error instanceof Error && 'code' in error && error.code === 'RECIPE_PARAMS_INVALID',
    );
    await assert.rejects(access(path.join(tempRoot, 'injected')), /ENOENT/u);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('validates retained long intents and executed parameters without rewriting the recipe', async () => {
  const tempRoot = await createTempRoot();
  try {
    const recipe = recipeDocument(
      {
        inspect: {
          action: 'command',
          cmd: 'pwd',
          intent:
            'Inspect {{params.market}} while preserving the archived parameter bindings and complete evidence package from the original completed validation run.',
          next: 'done',
        },
        done: { action: 'end', status: 'pass' },
      },
      {
        paramsSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            market: { type: 'string' },
            api_key_index: { type: 'integer' },
            network: { type: 'string', default: 'testnet' },
          },
          required: ['market', 'api_key_index'],
        },
      },
    );
    const artifactsDir = path.join(tempRoot, 'artifacts');
    const result = await createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    }).run({
      recipeDocument: recipe,
      artifactsDir,
      projectRoot: tempRoot,
      params: { market: 'BTC', api_key_index: 8 },
    });
    const invocationPath = path.join(artifactsDir, 'recipe-invocation.json');
    const invocation = (await readJsonFile(invocationPath)) as {
      params: Record<string, unknown>;
      recipeDigest: string;
    };
    assert.deepEqual(invocation.params, { market: 'BTC', api_key_index: 8, network: 'testnet' });
    assert.deepEqual(await readJsonFile(result.recipePath), recipe);
    assert.equal(
      (await validateRecipeCliInput({ recipePath: result.recipePath, artifactDir: artifactsDir }))
        .status,
      'valid',
    );
    await runRecipeRunnerCli([
      'validate',
      result.recipePath,
      '--artifact-dir',
      artifactsDir,
      '--json',
    ]);
    assert.equal(
      (
        await validateRecipeCliInput({
          recipePath: result.recipePath,
          artifactManifestPath: path.join(artifactsDir, 'artifact-manifest.json'),
          params: { market: 'BTC', api_key_index: 8 },
        })
      ).status,
      'valid',
    );
    const override = await validateRecipeCliInput({
      recipePath: result.recipePath,
      artifactDir: artifactsDir,
      params: { market: 'ETH', api_key_index: 8 },
    });
    assert.equal(override.status, 'invalid');
    assert.ok(override.findings.some((finding) => finding.code === 'recipe.invalid_invocation'));
    const manifestPath = path.join(artifactsDir, 'artifact-manifest.json');
    const manifest = (await readJsonFile(manifestPath)) as { artifacts: Array<{ path: string }> };
    await writeJsonFile(manifestPath, {
      ...manifest,
      artifacts: manifest.artifacts.filter((entry) => entry.path !== 'recipe-invocation.json'),
    });
    const unindexed = await validateRecipeCliInput({
      recipePath: result.recipePath,
      artifactDir: artifactsDir,
    });
    assert.equal(unindexed.status, 'invalid');
    assert.ok(unindexed.findings.some((finding) => finding.code === 'recipe.unindexed_invocation'));
    await writeJsonFile(manifestPath, manifest);
    invocation.params.market = 'ETH';
    await writeJsonFile(invocationPath, invocation);
    assert.equal(
      (await validateRecipeCliInput({ recipePath: result.recipePath, artifactDir: artifactsDir }))
        .status,
      'invalid',
    );
    await rm(invocationPath);
    assert.equal(
      (await validateRecipeCliInput({ recipePath: result.recipePath, artifactDir: artifactsDir }))
        .status,
      'invalid',
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('retains no credential values and refuses redacted execution inputs', async () => {
  const tempRoot = await createTempRoot();
  try {
    const recipe = recipeDocument(
      { done: { action: 'end', status: 'pass' } },
      {
        paramsSchema: {
          type: 'object',
          properties: { api_key: { type: 'string' } },
          required: ['api_key'],
          additionalProperties: false,
        },
      },
    );
    const artifactsDir = path.join(tempRoot, 'artifacts');
    const result = await createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    }).run({
      recipeDocument: recipe,
      artifactsDir,
      projectRoot: tempRoot,
      params: { api_key: 'fixture-secret-must-not-persist' },
    });
    for (const file of await listRelativeFiles(artifactsDir)) {
      assert.equal(
        (await readFile(path.join(artifactsDir, file), 'utf8')).includes(
          'fixture-secret-must-not-persist',
        ),
        false,
      );
    }
    const validated = await validateRecipeCliInput({
      recipePath: result.recipePath,
      artifactDir: artifactsDir,
    });
    assert.equal(validated.status, 'invalid');
    assert.ok(
      validated.findings.some(
        (finding) =>
          finding.code === 'recipe.invalid_invocation' && finding.message.includes('redacted'),
      ),
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('project read and artifact export actions reject symlink escapes', async () => {
  const tempRoot = await createTempRoot();
  const outsideRoot = await createTempRoot();
  try {
    const outsideFile = path.join(outsideRoot, 'secret.json');
    await writeFile(outsideFile, '{"secret":true}\n');
    await symlink(outsideFile, path.join(tempRoot, 'linked.json'));
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    });

    for (const [index, node] of [
      { action: 'assert_file', path: 'linked.json' },
      {
        action: 'assert_json',
        path: 'linked.json',
        assert: { path: '$.secret', operator: 'eq', value: true },
      },
      { action: 'index_artifacts', artifacts: ['linked.json'] },
    ].entries()) {
      const result = await runner.run({
        recipeDocument: createSingleActionRecipe(node),
        artifactsDir: path.join(tempRoot, `artifacts-${index}`),
        projectRoot: tempRoot,
      });
      assert.equal(result.status, 'fail');
      const trace = JSON.parse(await readFile(result.tracePath, 'utf-8')) as Array<{
        error?: string;
      }>;
      assert.match(trace.find((entry) => entry.error)?.error ?? '', /resolves outside its root/u);
    }

    await assert.rejects(
      runner.run({
        recipeDocument: createSingleActionRecipe({ action: 'watch_logs', path: 'linked.json' }),
        artifactsDir: path.join(tempRoot, 'watch-artifacts'),
        projectRoot: tempRoot,
      }),
      /resolves outside its root/u,
    );
  } finally {
    await Promise.all([
      rm(tempRoot, { recursive: true, force: true }),
      rm(outsideRoot, { recursive: true, force: true }),
    ]);
  }
});

test('artifact writes reject pre-existing symlink destinations', async () => {
  const tempRoot = await createTempRoot();
  const outsideRoot = await createTempRoot();
  try {
    await writeFile(path.join(tempRoot, 'proof.txt'), 'approved proof\n');
    const artifactsDir = path.join(tempRoot, 'artifacts');
    await mkdir(artifactsDir, { recursive: true });
    const outsideFile = path.join(outsideRoot, 'untouched.txt');
    await writeFile(outsideFile, 'do not replace\n');
    await symlink(outsideFile, path.join(artifactsDir, 'proof.txt'));
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    });
    const result = await runner.run({
      recipeDocument: createSingleActionRecipe({
        action: 'index_artifacts',
        artifacts: ['proof.txt'],
      }),
      artifactsDir,
      projectRoot: tempRoot,
    });
    assert.equal(result.status, 'fail');
    assert.equal(await readFile(outsideFile, 'utf-8'), 'do not replace\n');
  } finally {
    await Promise.all([
      rm(tempRoot, { recursive: true, force: true }),
      rm(outsideRoot, { recursive: true, force: true }),
    ]);
  }
});

test('artifact export rejects identical source and destination without truncating the source', async () => {
  const tempRoot = await createTempRoot();
  try {
    await writeFile(path.join(tempRoot, 'proof.txt'), 'approved proof\n');
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    });
    const result = await runner.run({
      recipeDocument: createSingleActionRecipe({
        action: 'index_artifacts',
        artifacts: ['proof.txt'],
      }),
      artifactsDir: tempRoot,
      projectRoot: tempRoot,
    });
    assert.equal(result.status, 'fail');
    assert.equal(await readFile(path.join(tempRoot, 'proof.txt'), 'utf-8'), 'approved proof\n');
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('screenshot capture composes with project artifact indexing across distinct roots', async () => {
  const tempRoot = await createTempRoot();
  const artifactsDir = path.join(tempRoot, 'run-artifacts');
  try {
    await mkdir(path.join(tempRoot, 'reports'), { recursive: true });
    await mkdir(artifactsDir, { recursive: true });
    await writeFile(path.join(tempRoot, 'reports/result.json'), '{"status":"ready"}\n');
    const baseManifest = testManifest(['end', 'index_artifacts']);
    const runner = createRecipeRunner({
      actionManifest: {
        ...baseManifest,
        actions: {
          ...baseManifest.actions,
          'ui.screenshot': testAction('ui.screenshot', {
            schema: {
              type: 'object',
              properties: { path: { type: 'string' } },
              required: ['path'],
              additionalProperties: false,
            },
            examples: [
              {
                action: 'ui.screenshot',
                intent: 'Record the rendered account summary for reviewer confirmation.',
                path: 'screenshots/proof.png',
                next: 'done',
              },
            ],
          }),
        },
      },
      adapters: [
        ...createStandardCoreAdapters({ actions: ['index_artifacts'] }),
        defineActionHandler({
          action: 'ui.screenshot',
          async execute(node, context) {
            const artifactPath = String(node.path);
            await writeFileWithinRoot(context.artifactsDir, artifactPath, 'captured image\n');
            const artifact = {
              path: artifactPath,
              type: 'screenshot' as const,
              nodeId: context.nodeId,
            };
            context.registerArtifact(artifact);
            return { artifacts: [artifact], output: { path: artifactPath } };
          },
        }),
      ],
    });
    const result = await runner.run({
      recipeDocument: recipeDocument({
        capture: {
          action: 'ui.screenshot',
          intent: 'Record the rendered account summary for reviewer confirmation.',
          path: 'screenshots/proof.png',
          next: 'index-report',
        },
        'index-report': {
          action: 'index_artifacts',
          intent: 'Publish the project-produced report.',
          artifacts: ['reports/result.json'],
          next: 'done',
        },
        done: { action: 'end', status: 'pass' },
      }),
      artifactsDir,
      projectRoot: tempRoot,
    });
    assert.equal(result.status, 'pass');
    assert.equal(
      await readFile(path.join(artifactsDir, 'screenshots/proof.png'), 'utf-8'),
      'captured image\n',
    );
    assert.equal(
      await readFile(path.join(artifactsDir, 'reports/result.json'), 'utf-8'),
      '{"status":"ready"}\n',
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('index_artifacts rejects entries whose nodeId does not match the indexing node', async () => {
  const tempRoot = await createTempRoot();
  try {
    const artifactsDir = path.join(tempRoot, 'artifacts');
    await mkdir(artifactsDir, { recursive: true });
    await writeFile(path.join(artifactsDir, 'result.json'), '{"ok":true}\n', 'utf-8');
    const adapter = createStandardCoreAdapters({ actions: ['index_artifacts'] })[0];
    assert.ok(adapter);

    const registered: unknown[] = [];
    const context = {
      nodeId: 'index-report',
      projectRoot: tempRoot,
      artifactsDir,
      params: {},
      outputs: {},
      env: {},
      registerArtifact: (entry: unknown) => {
        registered.push(entry);
      },
    };

    await assert.rejects(
      adapter.execute(
        {
          action: 'index_artifacts',
          artifacts: [{ path: 'result.json', type: 'report', nodeId: 'produce-report' }],
        },
        context,
      ),
      /must match indexing node index-report or be omitted/u,
    );
    assert.equal(registered.length, 0);

    const ok = await adapter.execute(
      { action: 'index_artifacts', artifacts: [{ path: 'result.json', type: 'report' }] },
      context,
    );
    assert.equal(ok.artifacts?.length, 1);
    assert.equal(ok.artifacts?.[0]?.nodeId, 'index-report');
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('artifact parent rejection does not create directories through an escaping symlink', async () => {
  const tempRoot = await createTempRoot();
  const outsideRoot = await createTempRoot();
  try {
    const artifactsDir = path.join(tempRoot, 'artifacts');
    await mkdir(artifactsDir, { recursive: true });
    await symlink(outsideRoot, path.join(artifactsDir, 'escape'));
    await assert.rejects(
      writeFileWithinRoot(artifactsDir, 'escape/created-before-reject/proof.txt', 'proof\n'),
      /resolves outside its root/u,
    );
    await assert.rejects(
      readFile(path.join(outsideRoot, 'created-before-reject', 'proof.txt')),
      /ENOENT/u,
    );
    await assert.rejects(access(path.join(outsideRoot, 'created-before-reject')), /ENOENT/u);
  } finally {
    await Promise.all([
      rm(tempRoot, { recursive: true, force: true }),
      rm(outsideRoot, { recursive: true, force: true }),
    ]);
  }
});

test('watch_logs defaults to run-scoped matching so stale pre-run lines do not pass', async () => {
  const tempRoot = await createTempRoot();
  try {
    await mkdir(path.join(tempRoot, 'logs'), { recursive: true });
    await writeFile(path.join(tempRoot, 'logs/app.log'), 'STALE_MARKER\n');
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    });

    const failRecipe = {
      $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
      title: 'stale watch_logs proof',
      description: 'Pre-run stale markers must not satisfy watch_logs.',
      workflow: {
        entry: 'append',
        nodes: {
          append: {
            action: 'command',
            intent: 'Append a fresh marker without rewriting the old log.',
            cmd: "node -e \"require('fs').appendFileSync('logs/app.log','FRESH_MARKER\\n')\"",
            next: 'watch',
          },
          watch: {
            action: 'watch_logs',
            intent: 'Check stale markers do not satisfy run-scoped log matching.',
            path: 'logs/app.log',
            contains: 'STALE_MARKER',
            next: 'done',
          },
          done: { action: 'end', status: 'pass' },
        },
      },
    };
    const failResult = await runner.run({
      recipeDocument: failRecipe,
      artifactsDir: path.join(tempRoot, 'artifacts-fail'),
      projectRoot: tempRoot,
    });
    assert.equal(failResult.status, 'fail');

    const passRecipe = {
      $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
      title: 'fresh watch_logs proof',
      description: 'Run-scoped watch_logs sees lines emitted during this run.',
      workflow: {
        entry: 'append',
        nodes: {
          append: {
            action: 'command',
            intent: 'Append a run-scoped marker to the log.',
            cmd: "node -e \"require('fs').appendFileSync('logs/app.log','RUN_SCOPED_MARKER\\n')\"",
            next: 'watch',
          },
          watch: {
            action: 'watch_logs',
            intent: 'Check the marker emitted during this run.',
            path: 'logs/app.log',
            contains: 'RUN_SCOPED_MARKER',
            next: 'done',
          },
          done: { action: 'end', status: 'pass' },
        },
      },
    };
    const passResult = await runner.run({
      recipeDocument: passRecipe,
      artifactsDir: path.join(tempRoot, 'artifacts-pass'),
      projectRoot: tempRoot,
    });
    assert.equal(passResult.status, 'pass');

    const fileScopeRecipe = {
      $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
      title: 'file scoped watch_logs proof',
      description: 'Recipes can explicitly scan the whole file when needed.',
      workflow: {
        entry: 'watch',
        nodes: {
          watch: {
            action: 'watch_logs',
            intent: 'Check whole-file matching remains opt-in.',
            path: 'logs/app.log',
            contains: 'STALE_MARKER',
            scope: 'file',
            next: 'done',
          },
          done: { action: 'end', status: 'pass' },
        },
      },
    };
    const fileScopeResult = await runner.run({
      recipeDocument: fileScopeRecipe,
      artifactsDir: path.join(tempRoot, 'artifacts-file-scope'),
      projectRoot: tempRoot,
    });
    assert.equal(fileScopeResult.status, 'pass');

    const libraryRoot = path.join(tempRoot, 'watch-library');
    await mkdir(path.join(libraryRoot, 'recipes', 'local'), { recursive: true });
    await writeJsonFile(path.join(libraryRoot, 'recipes', 'local', 'watch-stale.recipe.json'), {
      $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
      description: 'Checks that called recipes share the run-scoped log baseline.',
      workflow: {
        entry: 'watch',
        nodes: {
          watch: {
            action: 'watch_logs',
            intent: 'Check stale markers do not satisfy run-scoped log matching in recipes.',
            path: 'logs/app.log',
            contains: 'STALE_MARKER',
            next: 'done',
          },
          done: { action: 'end', status: 'pass' },
        },
      },
    });
    const nestedRecipe = {
      $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
      title: 'Nested recipe scoped watch_logs proof',
      description: 'Run-scoped watch_logs also applies inside called recipes.',
      workflow: {
        entry: 'append',
        nodes: {
          append: {
            action: 'command',
            intent: 'Append a fresh marker before calling the recipe.',
            cmd: "node -e \"require('fs').appendFileSync('logs/app.log','FLOW_FRESH_MARKER\\n')\"",
            next: 'call-recipe',
          },
          'call-recipe': {
            action: 'call',
            intent: 'Run a recipe whose watch_logs node must use the run baseline.',
            ref: 'local.watch-stale',
            next: 'done',
          },
          done: { action: 'end', status: 'pass' },
        },
      },
    };
    const nestedResult = await runner.run({
      recipeDocument: nestedRecipe,
      librarySources: [
        {
          name: 'watch-library',
          root: libraryRoot,
          provenance: { kind: 'library', trust: 'trusted', name: 'watch-library' },
        },
      ],
      artifactsDir: path.join(tempRoot, 'artifacts-nested'),
      projectRoot: tempRoot,
    });
    assert.equal(nestedResult.status, 'fail');
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('records one opt-in whole-recipe video and registers it in the artifact manifest', async () => {
  const tempRoot = await createTempRoot();
  try {
    const recipe = createSmokeRecipe();
    const starts: VideoRecorderStartRequest[] = [];
    const recorder: VideoRecorder = {
      name: 'fake-recorder',
      platform: 'test',
      async doctor() {
        return { ok: true, code: 'ok', message: 'ready' };
      },
      async start(request) {
        starts.push(request);
        return {
          async stop() {
            await writeFile(request.outputPath, 'fake mp4');
            return {
              segments: [
                {
                  path: request.outputPath.split(/[\\/]/u).at(-1)!,
                  recorder: {
                    name: 'fake-recorder',
                    platform: 'test',
                    target: { selector: 'pid', value: '123' },
                  },
                },
              ],
            };
          },
        };
      },
    };
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
      recording: {
        videoRecorder: recorder,
        targetProvider: {
          async resolveRecordingTarget() {
            return { kind: 'pid', pid: 123 };
          },
        },
      },
    });
    const result = await runner.run({
      recipeDocument: recipe,
      artifactsDir: path.join(tempRoot, 'artifacts'),
      projectRoot: tempRoot,
      recordVideo: { mode: 'full-run', maxFps: 24 },
    });

    assert.equal(result.status, 'pass');
    assert.equal(starts.length, 1);
    assert.equal(starts[0]?.nodeId, 'recipe-run');
    assert.equal(starts[0]?.record, 'full_run');
    assert.equal(starts[0]?.maxFps, 24);
    const files = await listRelativeFiles(path.join(tempRoot, 'artifacts'));
    assert.ok(files.includes('videos/recipe-run.mp4'));

    const manifest = await readJsonFile(result.artifactManifestPath);
    const video = (manifest as { artifacts: Array<Record<string, unknown>> }).artifacts.find(
      (artifact) => artifact.path === 'videos/recipe-run.mp4',
    );
    assert.deepEqual(video, {
      path: 'videos/recipe-run.mp4',
      type: 'video',
      mimeType: 'video/mp4',
      category: 'proof',
      label: 'Recipe run video',
      record: 'full_run',
      recorder: {
        name: 'fake-recorder',
        platform: 'test',
        target: { selector: 'pid', value: '123' },
      },
      maxFps: 24,
      sha256: createHash('sha256').update('fake mp4').digest('hex'),
      timelineUnavailableReason: 'Recorder does not provide timeline alignment.',
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('record-video stages privately and rejects a symlinked artifact destination', async () => {
  const tempRoot = await createTempRoot();
  const outsideRoot = await createTempRoot();
  try {
    const artifactsDir = path.join(tempRoot, 'artifacts');
    await mkdir(path.join(artifactsDir, 'videos'), { recursive: true });
    const outsideFile = path.join(outsideRoot, 'untouched.mp4');
    await writeFile(outsideFile, 'do not replace');
    await symlink(outsideFile, path.join(artifactsDir, 'videos', 'recipe-run.mp4'));
    let recorderOutputPath = '';
    const recorder: VideoRecorder = {
      name: 'fake-recorder',
      async start(request) {
        recorderOutputPath = request.outputPath;
        return {
          async stop() {
            await writeFile(request.outputPath, 'safe staged mp4');
            return { segments: [{ path: request.outputPath.split(/[\\/]/u).at(-1)! }] };
          },
        };
      },
    };
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
      recording: {
        videoRecorder: recorder,
        targetProvider: {
          async resolveRecordingTarget() {
            return { kind: 'pid', pid: 123 };
          },
        },
      },
    });
    const result = await runner.run({
      recipeDocument: createSmokeRecipe(),
      artifactsDir,
      projectRoot: tempRoot,
      recordVideo: true,
    });

    assert.equal(result.status, 'fail');
    assert.equal(await readFile(outsideFile, 'utf-8'), 'do not replace');
    assert.equal(recorderOutputPath.startsWith(`${artifactsDir}${path.sep}`), false);
  } finally {
    await Promise.all([
      rm(tempRoot, { recursive: true, force: true }),
      rm(outsideRoot, { recursive: true, force: true }),
    ]);
  }
});

test('record-video doctor failure writes a failed artifact package', async () => {
  const tempRoot = await createTempRoot();
  try {
    const recipe = createSmokeRecipe();
    const recorder: VideoRecorder = {
      name: 'fake-recorder',
      platform: 'test',
      async doctor() {
        return {
          ok: false,
          code: 'missing-permission',
          message: 'Screen Recording is disabled.',
          suggestedFix: 'Open permissions.',
        };
      },
      async start() {
        throw new Error('start should not run after doctor failure');
      },
    };
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
      recording: { videoRecorder: recorder },
    });
    const result = await runner.run({
      recipeDocument: recipe,
      artifactsDir: path.join(tempRoot, 'artifacts'),
      projectRoot: tempRoot,
      recordVideo: true,
    });

    assert.equal(result.status, 'fail');
    const files = await listRelativeFiles(path.join(tempRoot, 'artifacts'));
    assert.ok(files.includes('recipe.json'));
    assert.ok(files.includes('summary.json'));
    assert.ok(files.includes('trace.json'));
    assert.ok(files.includes('artifact-manifest.json'));
    assert.equal(files.includes('videos/recipe-run.mp4'), false);

    const summary = await readJsonFile(result.summaryPath);
    const trace = await readJsonFile(result.tracePath);
    const videoFailure = (trace as Array<{ nodeId: string; error?: string }>).find(
      (entry) => entry.nodeId === 'recipe-run:video',
    );
    assert.equal((summary as { status?: string }).status, 'fail');
    assert.match(videoFailure?.error ?? '', /fake-recorder doctor missing-permission/);
    assert.match(videoFailure?.error ?? '', /Open permissions/);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('record-video start failure removes partial MP4 and writes a failed artifact package', async () => {
  const tempRoot = await createTempRoot();
  try {
    const recorder: VideoRecorder = {
      name: 'fake-recorder',
      platform: 'test',
      async doctor() {
        return { ok: true, code: 'ok', message: 'ready' };
      },
      async start(request) {
        await writeFile(request.outputPath, 'partial mp4');
        throw new Error('start failed after partial write');
      },
    };
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
      recording: {
        videoRecorder: recorder,
        targetProvider: {
          async resolveRecordingTarget() {
            return { kind: 'pid', pid: 123 };
          },
        },
      },
    });
    const result = await runner.run({
      recipeDocument: createSmokeRecipe(),
      artifactsDir: path.join(tempRoot, 'artifacts'),
      projectRoot: tempRoot,
      recordVideo: true,
    });

    assert.equal(result.status, 'fail');
    const files = await listRelativeFiles(path.join(tempRoot, 'artifacts'));
    assert.equal(files.includes('videos/recipe-run.mp4'), false);

    const trace = await readJsonFile(result.tracePath);
    const videoFailure = (trace as Array<{ nodeId: string; error?: string }>).find(
      (entry) => entry.nodeId === 'recipe-run:video',
    );
    assert.match(videoFailure?.error ?? '', /start failed after partial write/);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('record-video stop failure removes partial MP4 and writes a failed artifact package', async () => {
  const tempRoot = await createTempRoot();
  try {
    const recorder: VideoRecorder = {
      name: 'fake-recorder',
      platform: 'test',
      async doctor() {
        return { ok: true, code: 'ok', message: 'ready' };
      },
      async start(request) {
        return {
          async stop() {
            await writeFile(request.outputPath, 'partial mp4');
            throw new Error('stop failed after partial write');
          },
        };
      },
    };
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
      recording: {
        videoRecorder: recorder,
        targetProvider: {
          async resolveRecordingTarget() {
            return { kind: 'pid', pid: 123 };
          },
        },
      },
    });
    const result = await runner.run({
      recipeDocument: createSmokeRecipe(),
      artifactsDir: path.join(tempRoot, 'artifacts'),
      projectRoot: tempRoot,
      recordVideo: true,
    });

    assert.equal(result.status, 'fail');
    const files = await listRelativeFiles(path.join(tempRoot, 'artifacts'));
    assert.equal(files.includes('videos/recipe-run.mp4'), false);

    const trace = await readJsonFile(result.tracePath);
    const videoFailure = (trace as Array<{ nodeId: string; error?: string }>).find(
      (entry) => entry.nodeId === 'recipe-run:video',
    );
    assert.match(videoFailure?.error ?? '', /stop failed after partial write/);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('record-video stream interruption keeps the partial MP4 and fails the run with CAPTURE_INTERRUPTED', async () => {
  const tempRoot = await createTempRoot();
  try {
    const interruption = {
      frames: 2400,
      mediaTimeMs: 79966.7,
      cause:
        'com.apple.ScreenCaptureKit.SCStreamErrorDomain -3805: Failed during stream due to application connection being interrupted',
    };
    const recorder: VideoRecorder = {
      name: 'fake-recorder',
      platform: 'test',
      async doctor() {
        return { ok: true, code: 'ok', message: 'ready' };
      },
      async start(request) {
        return {
          async stop() {
            await writeFile(request.outputPath, 'partial mp4');
            const now = Date.now();
            return {
              segments: [
                {
                  path: request.outputPath.split(/[\\/]/u).at(-1)!,
                  timing: {
                    framesMs: [0, 33.3],
                    durationMs: 66.7,
                    clock: {
                      source: 'coremedia-host-clock',
                      earliestZeroUnixMs: now - 1000,
                      latestZeroUnixMs: now - 999,
                    },
                  },
                },
              ],
              interruption,
            };
          },
        };
      },
    };
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
      recording: {
        videoRecorder: recorder,
        targetProvider: {
          async resolveRecordingTarget() {
            return { kind: 'window-id', windowId: '875' };
          },
        },
      },
    });
    const result = await runner.run({
      recipeDocument: createSmokeRecipe(),
      artifactsDir: path.join(tempRoot, 'artifacts'),
      projectRoot: tempRoot,
      recordVideo: true,
    });

    assert.equal(result.status, 'fail');
    assert.equal(result.captureInterruption?.videoPath, 'videos/recipe-run.mp4');
    assert.match(result.captureInterruption?.message ?? '', /^CAPTURE_INTERRUPTED: .*2400 frames/u);
    assert.equal(
      await readFile(path.join(tempRoot, 'artifacts', 'videos/recipe-run.mp4'), 'utf-8'),
      'partial mp4',
    );
    const manifest = (await readJsonFile(result.artifactManifestPath)) as {
      artifacts: Array<Record<string, unknown>>;
    };
    const video = manifest.artifacts.find((artifact) => artifact.type === 'video');
    assert.deepEqual(video?.interruption, interruption);

    const trace = (await readJsonFile(result.tracePath)) as Array<Record<string, unknown>>;
    const videoFailure = trace.find((entry) => entry.nodeId === 'recipe-run:video');
    assert.equal(videoFailure?.ok, false);
    assert.equal(videoFailure?.error_code, 'CAPTURE_INTERRUPTED');
    assert.equal(videoFailure?.cause_class, 'environment');
    const summary = (await readJsonFile(result.summaryPath)) as {
      status: string;
      cause_counts: Record<string, number>;
    };
    assert.equal(summary.status, 'fail');
    assert.equal(summary.cause_counts.environment, 1);
    // The timeline is written after the interruption entry, so it binds the final trace.
    const timeline = (await readJsonFile(
      path.join(tempRoot, 'artifacts', String(video?.timelinePath)),
    )) as { traceDigest?: string };
    assert.equal(timeline.traceDigest, digestRecipeDocument(trace));
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('record-video stop success still requires a non-empty MP4 artifact', async () => {
  const tempRoot = await createTempRoot();
  try {
    const recorder: VideoRecorder = {
      name: 'fake-recorder',
      platform: 'test',
      async doctor() {
        return { ok: true, code: 'ok', message: 'ready' };
      },
      async start(request) {
        return {
          async stop() {
            return { segments: [{ path: request.outputPath.split(/[\\/]/u).at(-1)! }] };
          },
        };
      },
    };
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
      recording: {
        videoRecorder: recorder,
        targetProvider: {
          async resolveRecordingTarget() {
            return { kind: 'pid', pid: 123 };
          },
        },
      },
    });
    const result = await runner.run({
      recipeDocument: createSmokeRecipe(),
      artifactsDir: path.join(tempRoot, 'artifacts'),
      projectRoot: tempRoot,
      recordVideo: true,
    });

    assert.equal(result.status, 'fail');
    const files = await listRelativeFiles(path.join(tempRoot, 'artifacts'));
    assert.equal(files.includes('videos/recipe-run.mp4'), false);

    const trace = await readJsonFile(result.tracePath);
    const videoFailure = (trace as Array<{ nodeId: string; error?: string }>).find(
      (entry) => entry.nodeId === 'recipe-run:video',
    );
    assert.match(videoFailure?.error ?? '', /Recording output is missing/);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('aborted video cleanup removes partial MP4 written during recorder stop', async () => {
  const tempRoot = await createTempRoot();
  try {
    const artifactsDir = path.join(tempRoot, 'artifacts');
    const outputPath = path.join(artifactsDir, 'videos/recipe-run.mp4');
    await mkdir(path.dirname(outputPath), { recursive: true });
    const errors: string[] = [];

    await cleanupAbortedRunVideoRecording(
      {
        outputPath,
        recording: {
          async stop() {
            await writeFile(outputPath, 'partial mp4');
            return {};
          },
        },
      },
      {
        info() {},
        warn() {},
        error(message) {
          errors.push(message);
        },
      },
    );

    assert.equal((await listRelativeFiles(artifactsDir)).includes('videos/recipe-run.mp4'), false);
    assert.deepEqual(errors, []);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('runner rejects proof-window video mode until focused clips are implemented', async () => {
  const tempRoot = await createTempRoot();
  try {
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    });
    const unsupportedRecordVideo = { mode: 'proof-window' } as unknown as Parameters<
      typeof runner.run
    >[0]['recordVideo'];

    await assert.rejects(
      () =>
        runner.run({
          recipeDocument: createSmokeRecipe(),
          artifactsDir: path.join(tempRoot, 'artifacts'),
          projectRoot: tempRoot,
          recordVideo: unsupportedRecordVideo,
        }),
      /proof-window mode is reserved for future focused clips/,
    );

    const unknownRecordVideo = { mode: 'focused-clip' } as unknown as Parameters<
      typeof runner.run
    >[0]['recordVideo'];
    await assert.rejects(
      () =>
        runner.run({
          recipeDocument: createSmokeRecipe(),
          artifactsDir: path.join(tempRoot, 'unknown-artifacts'),
          projectRoot: tempRoot,
          recordVideo: unknownRecordVideo,
        }),
      /recordVideo mode must be full-run or off/,
    );
    await assert.rejects(
      () =>
        runner.run({
          recipeDocument: createSmokeRecipe(),
          artifactsDir: path.join(tempRoot, 'gif-artifacts'),
          projectRoot: tempRoot,
          // @ts-expect-error stillFormat accepts only 'webp' or 'png'.
          recordVideo: { mode: 'full-run', stillFormat: 'gif' },
        }),
      /Recording stillFormat must be webp or png, got "gif"/,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('capture-helper recorder stop sends SIGINT and returns recorder metadata', async () => {
  const tempRoot = await createTempRoot();
  try {
    const helperPath = path.join(tempRoot, 'fake-capture-helper.cjs');
    const readyPath = path.join(tempRoot, 'ready.txt');
    await writeFile(
      helperPath,
      `#!/usr/bin/env node
const { writeFileSync } = require('node:fs');
if (process.argv[2] === 'version') { console.log(JSON.stringify({ capabilities: [] })); process.exit(0); }
const output = process.argv[process.argv.indexOf('--output') + 1];
process.on('SIGINT', () => {
  writeFileSync(output, 'fake mp4');
  process.exit(0);
});
writeFileSync(${JSON.stringify(readyPath)}, 'ready');
setInterval(() => {}, 1000);
`,
    );
    await chmod(helperPath, 0o755);

    const outputPath = path.join(tempRoot, 'recording.mp4');
    const recorder = createCaptureHelperVideoRecorder({ captureHelperPath: helperPath });
    const active = await recorder.start({
      outputPath,
      target: { kind: 'pid', pid: 123 },
      nodeId: 'recipe-run',
      record: 'full_run',
    });
    await waitForFile(readyPath);
    const result = await active.stop();

    assert.match(await readFile(outputPath, 'utf-8'), /fake mp4/);
    assert.deepEqual(result.segments[0]?.recorder, {
      name: 'capture-helper',
      platform: 'macos',
      target: { selector: 'pid', value: '123' },
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('capture-helper recorder stop times out when the helper ignores SIGINT', async () => {
  const tempRoot = await createTempRoot();
  try {
    const helperPath = path.join(tempRoot, 'stuck-capture-helper.cjs');
    const readyPath = path.join(tempRoot, 'stuck-ready.txt');
    await writeFile(
      helperPath,
      `#!/usr/bin/env node
const { writeFileSync } = require('node:fs');
if (process.argv[2] === 'version') { console.log(JSON.stringify({ capabilities: [] })); process.exit(0); }
process.on('SIGINT', () => {});
writeFileSync(${JSON.stringify(readyPath)}, 'ready');
setInterval(() => {}, 1000);
`,
    );
    await chmod(helperPath, 0o755);

    const recorder = createCaptureHelperVideoRecorder({
      captureHelperPath: helperPath,
      stopTimeoutMs: 50,
    });
    const active = await recorder.start({
      outputPath: path.join(tempRoot, 'recording.mp4'),
      target: { kind: 'pid', pid: 123 },
      nodeId: 'recipe-run',
      record: 'full_run',
    });

    await waitForFile(readyPath);
    await assert.rejects(() => active.stop(), /did not stop within 50ms after SIGINT/);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('writes runner provenance into strict v1 runtime artifacts when configured', async () => {
  const tempRoot = await createTempRoot();
  try {
    const recipe = createSmokeRecipe();
    const recipePath = path.join(tempRoot, 'recipe.json');
    const artifactsDir = path.join(tempRoot, 'artifacts');
    const runner = {
      source: '/tmp/example-runner',
      git_ref: '0123456789abcdef',
      name: '@example/recipe-runner',
    };
    await writeJsonFile(recipePath, recipe);

    const recipeRunner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
      runner,
    });
    const result = await recipeRunner.run({ recipePath, artifactsDir, projectRoot: tempRoot });

    assert.equal(result.status, 'pass');
    const summary = await readJsonFile(path.join(artifactsDir, 'summary.json'));
    const trace = await readJsonFile(path.join(artifactsDir, 'trace.json'));
    const manifest = await readJsonFile(path.join(artifactsDir, 'artifact-manifest.json'));

    assert.deepEqual((summary as { runner?: unknown }).runner, runner);
    assert.deepEqual((trace as { metadata?: { runner?: unknown } }).metadata?.runner, runner);
    assert.deepEqual(
      (manifest as { provenance?: { runner?: unknown } }).provenance?.runner,
      runner,
    );
    assert.ok(Array.isArray((trace as { entries?: unknown }).entries));
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('executes preparation, proof, and teardown through one explicit graph', async () => {
  const tempRoot = await createTempRoot();
  try {
    const recipe = {
      $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
      title: 'Explicit lifecycle recipe',
      description: 'Expresses preparation and proof in one graph with guaranteed teardown.',
      workflow: {
        entry: 'prepare',
        teardown: 'restore',
        nodes: {
          prepare: {
            action: 'command',
            intent: 'Prepare deterministic state before evaluating the claim.',
            cmd: "node -e \"require('fs').writeFileSync('order.txt','prepare\\n')\"",
            next: 'proof',
          },
          proof: {
            action: 'command',
            intent: 'Capture the runtime evidence for the claim.',
            cmd: "node -e \"require('fs').appendFileSync('order.txt','proof\\n')\"",
            next: 'done',
          },
          done: { action: 'end', status: 'pass' },
          restore: {
            action: 'command',
            intent: 'Restore the environment after evidence collection.',
            cmd: "node -e \"require('fs').appendFileSync('order.txt','teardown\\n')\"",
            next: 'restored',
          },
          restored: { action: 'end', status: 'pass' },
        },
      },
    };
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    });
    const result = await runner.run({
      recipeDocument: recipe,
      artifactsDir: path.join(tempRoot, 'artifacts'),
      projectRoot: tempRoot,
    });

    assert.equal(result.status, 'pass');
    assert.equal(
      await readFile(path.join(tempRoot, 'order.txt'), 'utf-8'),
      'prepare\nproof\nteardown\n',
    );
    const trace = await readJsonFile(result.tracePath);
    assert.deepEqual(
      (trace as Array<{ nodeId: string }>).map((entry) => entry.nodeId),
      ['prepare', 'proof', 'done', 'restore', 'restored'],
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

function stopAfterRecipe(): Record<string, unknown> {
  const append = (line: string) =>
    `node -e "require('fs').appendFileSync('order.txt','${line}\\n')"`;
  return {
    $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
    description: 'Proves one scroll-like node in isolation, then restores the environment.',
    workflow: {
      entry: 'prepare',
      teardown: 'restore',
      nodes: {
        prepare: {
          action: 'command',
          intent: 'Prepare deterministic state before evaluating the claim.',
          cmd: append('prepare'),
          next: 'reveal',
        },
        reveal: {
          action: 'command',
          intent: 'Reveal the single node under investigation.',
          cmd: append('reveal'),
          next: 'compose',
        },
        compose: {
          action: 'command',
          intent: 'Continue into the larger composed flow.',
          cmd: append('compose'),
          next: 'done',
        },
        done: { action: 'end', status: 'pass' },
        restore: {
          action: 'command',
          intent: 'Restore the environment after evidence collection.',
          cmd: append('teardown'),
          next: 'restored',
        },
        restored: { action: 'end', status: 'pass' },
      },
    },
  };
}

test('stopAfterNode runs the graph through the named node, then the declared teardown', async () => {
  const tempRoot = await createTempRoot();
  try {
    const recipe = stopAfterRecipe();
    const original = structuredClone(recipe);
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    });
    const result = await runner.run({
      recipeDocument: recipe,
      artifactsDir: path.join(tempRoot, 'artifacts'),
      projectRoot: tempRoot,
      stopAfterNode: 'reveal',
    });

    assert.equal(result.status, 'pass');
    assert.equal(
      await readFile(path.join(tempRoot, 'order.txt'), 'utf-8'),
      'prepare\nreveal\nteardown\n',
    );
    const trace = (await readJsonFile(result.tracePath)) as Array<{ nodeId: string }>;
    assert.deepEqual(
      trace.map((entry) => entry.nodeId),
      ['prepare', 'reveal', 'restore', 'restored'],
    );
    const summary = (await readJsonFile(result.summaryPath)) as Record<string, unknown>;
    assert.equal(summary.stopAfterNode, 'reveal');
    const artifactsDir = path.dirname(result.summaryPath);
    const packageResult = validateRecipeArtifactPackage({
      recipe: await readJsonFile(result.recipePath),
      trace,
      summary,
      manifest: await readJsonFile(result.artifactManifestPath),
      recipeResolution: await readJsonFile(path.join(artifactsDir, 'recipe-resolution.json')),
      artifactPaths: await listRelativeFiles(artifactsDir),
    });
    assert.equal(packageResult.status, 'valid', JSON.stringify(packageResult.findings));
    assert.deepEqual(
      packageResult.findings.map((finding) => [finding.severity, finding.code]),
      [['warning', 'artifact_package.partial_run']],
    );
    // The graph is untouched: no edge rewrites, no probe parameters.
    assert.deepEqual(recipe, original);
    assert.deepEqual(await readJsonFile(result.recipePath), original);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('the summary records the task-provided actions the host passes', async () => {
  const tempRoot = await createTempRoot();
  try {
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    });
    const taskActions = [
      { action: 'task.read_book', official: false, digest: 'sha256:task' },
      { action: 'ui.wait_for', official: true, shadows: ['metamask-harness'] },
    ];
    const result = await runner.run({
      recipeDocument: stopAfterRecipe(),
      artifactsDir: path.join(tempRoot, 'artifacts'),
      projectRoot: tempRoot,
      taskActions,
    });
    assert.equal(result.status, 'pass');
    const summary = (await readJsonFile(result.summaryPath)) as Record<string, unknown>;
    assert.deepEqual(summary.taskActions, taskActions);
    const artifactsDir = path.dirname(result.summaryPath);
    const packageResult = validateRecipeArtifactPackage({
      recipe: await readJsonFile(result.recipePath),
      trace: await readJsonFile(result.tracePath),
      summary,
      manifest: await readJsonFile(result.artifactManifestPath),
      recipeResolution: await readJsonFile(path.join(artifactsDir, 'recipe-resolution.json')),
      artifactPaths: await listRelativeFiles(artifactsDir),
    });
    assert.equal(packageResult.status, 'valid', JSON.stringify(packageResult.findings));
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('stopAfterNode rejects nodes outside the main graph before running anything', async () => {
  const tempRoot = await createTempRoot();
  try {
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    });
    for (const stopAfterNode of ['restore', 'no-such-node', 'done']) {
      await assert.rejects(
        runner.run({
          recipeDocument: stopAfterRecipe(),
          artifactsDir: path.join(tempRoot, 'artifacts'),
          projectRoot: tempRoot,
          stopAfterNode,
        }),
        (error: unknown) =>
          error instanceof Error &&
          (error as { code?: string }).code === 'RECIPE_STOP_AFTER_NODE_INVALID' &&
          error.message.includes(stopAfterNode),
      );
    }
    await assert.rejects(readFile(path.join(tempRoot, 'order.txt'), 'utf-8'));
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('stopAfterNode fails as harness when a branch ends the graph before the node', async () => {
  const tempRoot = await createTempRoot();
  try {
    const recipe = stopAfterRecipe() as {
      workflow: { nodes: Record<string, Record<string, unknown>> };
    };
    recipe.workflow.nodes.prepare = {
      action: 'switch',
      intent: 'Route to the reveal node only when the fixture asks for it.',
      value: 'skip',
      equals: 'reveal',
      cases: { match: 'reveal' },
      default: 'done',
    };
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    });
    const result = await runner.run({
      recipeDocument: recipe,
      artifactsDir: path.join(tempRoot, 'artifacts'),
      projectRoot: tempRoot,
      stopAfterNode: 'reveal',
    });
    assert.equal(result.status, 'fail');
    const trace = (await readJsonFile(result.tracePath)) as Array<Record<string, unknown>>;
    const stop = trace.find((entry) => entry.nodeId === 'done');
    assert.equal(stop?.ok, false);
    assert.equal(stop?.cause_class, 'harness');
    assert.match(String(stop?.error), /stop-after-node reveal was not reached/u);
    assert.deepEqual(
      trace.map((entry) => entry.nodeId),
      ['prepare', 'done', 'restore', 'restored'],
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('ui.scroll keeps absolute and relative inputs apart', async () => {
  const tempRoot = await createTempRoot();
  const executed: Array<Record<string, unknown>> = [];
  try {
    const manifest = testManifest(['ui.scroll', 'end']);
    manifest.actions['ui.scroll']!.schema = {
      type: 'object',
      additionalProperties: false,
      properties: {
        test_id: stringParam,
        offset_x: numberParam,
        offset_y: numberParam,
        delta_x: numberParam,
        delta_y: numberParam,
        scroll_into_view: { type: 'boolean' },
      },
    };
    const transport: UiActionTransport = {
      async execute(_action, node) {
        executed.push(node);
        return { scrolled: true };
      },
    };
    const run = async (params: Record<string, unknown>) => {
      const runner = createRecipeRunner({
        actionManifest: manifest,
        adapters: [
          ...createStandardUiAdapters({ transport, actions: ['ui.scroll'] }),
          ...createStandardCoreAdapters({ actions: ['end'] }),
        ],
      });
      const result = await runner.run({
        recipeDocument: recipeDocument({
          move: {
            action: 'ui.scroll',
            intent: 'Move the list for review.',
            test_id: 'orders',
            ...params,
            next: 'done',
          },
          done: { action: 'end', status: 'pass' },
        }),
        artifactsDir: path.join(
          tempRoot,
          `artifacts-${executed.length}-${Object.keys(params).join('-')}`,
        ),
        projectRoot: tempRoot,
      });
      const trace = (await readJsonFile(result.tracePath)) as Array<Record<string, unknown>>;
      return { status: result.status, move: trace[0]! };
    };

    assert.equal((await run({ offset_y: 240 })).status, 'pass');
    assert.equal((await run({ delta_y: 120 })).status, 'pass');
    const mixed = await run({ offset_y: 240, delta_y: 120 });
    assert.equal(mixed.status, 'fail');
    assert.equal(mixed.move.cause_class, 'harness');
    assert.match(
      String(mixed.move.error),
      /offset_x\/offset_y \(absolute\) or delta_x\/delta_y \(relative\), not both/u,
    );
    const intoView = await run({ delta_y: 120, scroll_into_view: true });
    assert.equal(intoView.status, 'fail');
    assert.match(String(intoView.move.error), /use ui\.scroll_to/u);
    assert.deepEqual(
      executed.map((node) => [node.offset_y, node.delta_y]),
      [
        [240, undefined],
        [undefined, 120],
      ],
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

// Just enough DOM to run the CDP page expressions, with a browser's shadow-root
// rules: a closed root is reachable only through the reference attachShadow
// returns, and the tree walker, getElementById, querySelectorAll and innerText
// stay in the light tree. `forceOpenShadow` makes every root open, to show the
// closed mode is what keeps HUD text out of the page queries.
type FakeParentNode = FakeParent;

class FakeText {
  readonly nodeType = 3;
  parentNode: FakeParentNode | null = null;
  constructor(public nodeValue: string) {}
  get parentElement(): FakeElement | null {
    return this.parentNode instanceof FakeElement ? this.parentNode : null;
  }
}

type FakeChild = FakeText | FakeElement;

class FakeParent {
  parentNode: FakeParentNode | null = null;
  childNodes: FakeChild[] = [];
  append(...nodes: Array<FakeChild | string>): void {
    for (const entry of nodes) {
      const node = typeof entry === 'string' ? new FakeText(entry) : entry;
      if (node instanceof FakeElement) node.remove();
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }
  appendChild(node: FakeChild): FakeChild {
    this.append(node);
    return node;
  }
  get children(): FakeElement[] {
    return this.childNodes.filter((node): node is FakeElement => node instanceof FakeElement);
  }
  // Light-tree descendants only, as in a browser.
  descendants(): FakeElement[] {
    return this.children.flatMap((child) => [child, ...child.descendants()]);
  }
  querySelectorAll(selector: string): FakeElement[] {
    return this.descendants().filter((element) => element.matches(selector));
  }
  get textContent(): string {
    return this.childNodes
      .map((node) => (node instanceof FakeText ? node.nodeValue : node.textContent))
      .join('');
  }
  set textContent(value: string) {
    this.childNodes = [];
    if (value) this.append(value);
  }
}

class FakeShadowRoot extends FakeParent {
  readonly nodeType = 11;
  constructor(public host: FakeElement) {
    super();
  }
}

const RECT = { x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20 };

class FakeElement extends FakeParent {
  readonly nodeType = 1;
  readonly tagName: string;
  id = '';
  disabled = false;
  shadowRoot: FakeShadowRoot | null = null;
  rect: typeof RECT | undefined;
  computed: Record<string, string> = {};
  readonly style: Record<string, unknown> = {
    setProperty() {},
    removeProperty() {},
  };
  readonly #attributes = new Map<string, string>();
  constructor(
    readonly owner: FakeDocument,
    tag: string,
  ) {
    super();
    this.tagName = tag.toUpperCase();
  }
  get parentElement(): FakeElement | null {
    return this.parentNode instanceof FakeElement ? this.parentNode : null;
  }
  get innerText(): string {
    return this.textContent;
  }
  set innerHTML(value: string) {
    assert.equal(value, '', 'the HUD sets innerHTML only to clear it');
    this.childNodes = [];
  }
  setAttribute(name: string, value: string): void {
    this.#attributes.set(name, String(value));
  }
  getAttribute(name: string): string | null {
    return this.#attributes.get(name) ?? null;
  }
  matches(selector: string): boolean {
    return selector.split(',').some((part) => {
      const simple = part.trim();
      if (simple === '*') return true;
      if (simple.startsWith('#')) return this.id === simple.slice(1);
      const attribute = /^\[([\w-]+)(?:="?([^"\]]*)"?)?\]$/u.exec(simple);
      if (attribute) {
        const value = this.getAttribute(attribute[1]!);
        return value !== null && (attribute[2] === undefined || value === attribute[2]);
      }
      return this.tagName === simple.toUpperCase();
    });
  }
  remove(): void {
    if (!this.parentNode) return;
    this.parentNode.childNodes = this.parentNode.childNodes.filter((node) => node !== this);
    this.parentNode = null;
  }
  attachShadow({ mode }: { mode: 'open' | 'closed' }): FakeShadowRoot {
    const root = new FakeShadowRoot(this);
    this.owner.shadowRoots.set(this, root);
    if (mode === 'open' || this.owner.forceOpenShadow) this.shadowRoot = root;
    return root;
  }
  getRootNode(): FakeParent {
    return this.parentNode instanceof FakeElement
      ? this.parentNode.getRootNode()
      : (this.parentNode ?? this);
  }
  getClientRects(): unknown[] {
    return [RECT];
  }
  getBoundingClientRect(): typeof RECT {
    return this.rect ?? RECT;
  }
  scrollIntoView(): void {}
  focus(): void {}
}

class FakeDocument extends FakeParent {
  readonly nodeType = 9;
  forceOpenShadow = false;
  // Every root attached, closed ones included, for the test to inspect.
  readonly shadowRoots = new Map<FakeElement, FakeShadowRoot>();
  readonly documentElement: FakeElement;
  readonly body: FakeElement;
  constructor() {
    super();
    this.documentElement = new FakeElement(this, 'html');
    this.body = new FakeElement(this, 'body');
    this.append(this.documentElement);
    this.documentElement.append(this.body);
  }
  createElement(tag: string): FakeElement {
    return new FakeElement(this, tag);
  }
  getElementById(id: string): FakeElement | null {
    return this.descendants().find((element) => element.id === id) ?? null;
  }
  createTreeWalker(root: FakeParent): { nextNode(): FakeText | null } {
    const texts: FakeText[] = [];
    const visit = (parent: FakeParent): void => {
      for (const node of parent.childNodes) {
        if (node instanceof FakeText) texts.push(node);
        else visit(node);
      }
    };
    visit(root);
    let index = 0;
    return { nextNode: () => texts[index++] ?? null };
  }
  elementFromPoint(): FakeElement {
    return this.body;
  }
}

function element(document: FakeDocument, tag: string, text = ''): FakeElement {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

// A CDP page over the fake DOM: Runtime.evaluate runs the expression in it, and
// mouse events are recorded.
function fakeDomPage(document: FakeDocument): { page: CdpWebPage; mouse: string[] } {
  const mouse: string[] = [];
  const context = vm.createContext({
    document,
    window: { innerWidth: 1_000, innerHeight: 1_000 },
    innerWidth: 1_000,
    innerHeight: 1_000,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (callback: () => void) => callback(),
    getComputedStyle: (node?: FakeElement) => ({
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      overflow: 'visible',
      overflowX: 'visible',
      overflowY: 'visible',
      ...node?.computed,
    }),
  });
  const page = new CdpWebPage({
    close() {},
    async call(method: string, params: Record<string, unknown> = {}) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
      if (method === 'Input.dispatchMouseEvent') {
        mouse.push(String(params.type));
        return {};
      }
      assert.equal(method, 'Runtime.evaluate');
      try {
        const value: unknown = await vm.runInContext(String(params.expression), context);
        return {
          result: { value: value === undefined ? undefined : JSON.parse(JSON.stringify(value)) },
        };
      } catch (error) {
        return { exceptionDetails: { exception: { description: (error as Error).message } } };
      }
    },
  } as never);
  return { page, mouse };
}

function hudTransport(page: CdpWebPage): ReturnType<typeof createCdpWebUiTransport> {
  return createCdpWebUiTransport({
    async withPage(_input, callback) {
      return callback(page);
    },
  });
}

test('CDP app.hud preserves the whole intent and caps only auxiliary text in a closed shadow root', async () => {
  const document = new FakeDocument();
  const { page } = fakeDomPage(document);
  const transport = hudTransport(page);
  const markup = `<img src=x onerror="alert(1)"> ${'a'.repeat(400)}`;
  const capped = `${markup.slice(0, 179)}…`;
  // An emoji straddles the cut: it is kept whole or dropped, never split.
  const emoji = `${'b'.repeat(178)}😀😀${'c'.repeat(10)}`;
  const context = { nodeId: 'step' } as never;
  const base = {
    title: emoji,
    intent: markup,
    status: 'running',
    display: { showTitle: true, showDetail: true },
    progress: { current: 2, total: 5 },
  };

  const drawn = async (node: Record<string, unknown>): Promise<string[]> => {
    await transport.execute('app.hud', node, context);
    const hosts = document.body.children.filter((child) => child.id === 'farmslot-recipe-hud');
    assert.equal(hosts.length, 1);
    const host = hosts[0]!;
    assert.equal(host.getAttribute('aria-hidden'), 'true');
    assert.equal(host.shadowRoot, null);
    assert.equal(host.childNodes.length, 0);
    const root = document.shadowRoots.get(host)!;
    // Every node is a div, and every recipe value is a text node.
    assert.ok(root.descendants().every((node) => node.tagName === 'DIV'));
    const [body, progress] = root.children[0]!.children;
    assert.equal(progress!.textContent, '2/5');
    const intent = body!.children.find(
      (line) => line.getAttribute('data-farmslot-hud-intent') === '',
    );
    for (const clip of ['WebkitLineClamp', 'textOverflow', 'maxHeight', 'overflow'])
      assert.equal(intent!.style[clip], undefined, `the intent sets ${clip}`);
    assert.deepEqual([intent!.style.fontSize, intent!.style.lineHeight], ['16px', '20px']);
    assert.equal(host.style.maxHeight, undefined);
    assert.equal(host.style.overflow, undefined);
    return body!.children.map((line) => line.textContent);
  };

  assert.deepEqual(await drawn({ ...base, error: markup }), [
    `${'b'.repeat(178)}😀…`,
    markup,
    `error: ${capped}`,
  ]);
  assert.deepEqual(await drawn({ ...base, detail: `${markup} detail` }), [
    `${'b'.repeat(178)}😀…`,
    markup,
    capped,
  ]);
});

test('CDP app.hud widens the card and shows the step that just finished across page connections', async () => {
  const document = new FakeDocument();
  // getPage connects a new page per action, as the command-center runner does.
  const transport = createCdpWebUiTransport({ getPage: async () => fakeDomPage(document).page });
  const draw = async (node: Record<string, unknown>, nodeId: string) => {
    const display = { layout: 'card' };
    await transport.execute('app.hud', { display, progress: { current: 1, total: 2 }, ...node }, {
      nodeId,
    } as never);
    const host = document.getElementById('farmslot-recipe-hud')!;
    const [body] = document.shadowRoots.get(host)!.children[0]!.children;
    return { host, lines: body!.children };
  };
  const texts = async (node: Record<string, unknown>, nodeId: string) =>
    (await draw(node, nodeId)).lines.map((line) => line.textContent);

  const { host } = await draw({ intent: 'Open the market', status: 'running' }, 'open');
  assert.equal(host.style.width, '500px');
  assert.equal(host.style.maxWidth, 'min(500px, calc(100vw - 16px))');
  assert.deepEqual(await texts({ intent: 'Open the market', status: 'pass' }, 'open'), [
    'Open the market',
  ]);
  const { lines } = await draw({ intent: 'Close the position', status: 'running' }, 'close');
  assert.deepEqual(
    lines.map((line) => line.textContent),
    ['Close the position', '✓ Open the market'],
  );
  assert.deepEqual(
    [lines[1]!.style.color, lines[1]!.style.fontSize, lines[1]!.style.whiteSpace],
    ['rgba(255,255,255,0.55)', '11px', 'nowrap'],
  );
  const failed = await draw(
    { intent: 'Close the position', status: 'fail', error: 'Selector not found' },
    'close',
  );
  // A failing step stays the main line, in the fail colour, rather than repeating below.
  assert.deepEqual(
    failed.lines.map((line) => line.textContent),
    ['Close the position', 'error: Selector not found'],
  );
  assert.equal(failed.lines[0]!.style.color, '#ff8a8a');
  const done = await draw(
    { text: 'Recipe failed', status: 'fail', progress: { complete: true } },
    'recipe-complete',
  );
  assert.deepEqual(
    done.lines.map((line) => line.textContent),
    ['Recipe failed'],
  );
  assert.equal(done.lines[0]!.style.color, '#ff8a8a');
  assert.deepEqual(await texts({ intent: 'Open the market', status: 'running' }, 'open'), [
    'Open the market',
  ]);
  await texts({ intent: 'Open the market', status: 'pass' }, 'open');
  await transport.execute('app.hud', { clear: true }, { nodeId: 'clear' } as never);
  assert.deepEqual(await texts({ intent: 'Close the position', status: 'running' }, 'close'), [
    'Close the position',
  ]);
});

test('CDP ui.wait_for text and text-target presses never match the HUD text', async () => {
  const document = new FakeDocument();
  // A focus-managed app root: a text-target press reads its whole innerText.
  document.body.setAttribute('tabindex', '-1');
  document.body.append(element(document, 'div', 'Unlock'), element(document, 'button', 'Unlock'));
  const { page, mouse } = fakeDomPage(document);
  const transport = hudTransport(page);
  const hud = {
    intent: 'Confirm the Buy entry is visibly ready on wallet home',
    status: 'running',
    progress: { current: 1, total: 3 },
  };
  await transport.execute('app.hud', hud, { nodeId: 'wait-home' } as never);

  await assert.rejects(page.waitFor({ text: 'Buy', timeoutMs: 150 }), /ui\.wait_for timed out/u);
  assert.deepEqual(await page.waitFor({ text: 'Buy', expected: 'absent', timeoutMs: 150 }), {
    matched: true,
  });
  assert.deepEqual(await page.waitFor({ text: 'Unlock', timeoutMs: 150 }), { matched: true });
  await assert.rejects(page.clickText('Buy'), /Text target not found: Buy/u);
  assert.deepEqual(mouse, []);

  // The same HUD in an open root would satisfy the wait: the closed root is the fix.
  document.forceOpenShadow = true;
  await transport.execute('app.hud', hud, { nodeId: 'wait-home' } as never);
  assert.deepEqual(await page.waitFor({ text: 'Buy', timeoutMs: 150 }), { matched: true });
});

test('CDP ui.scroll maps offset_y to an absolute position and delta_y to relative movement', async () => {
  const calls: Array<Record<string, unknown>> = [];
  const transport = createCdpWebUiTransport({
    async withPage(_input, callback) {
      return callback({
        async scroll(options: Record<string, unknown>) {
          calls.push(options);
          return { scrolled: true };
        },
        async waitForDomSettled() {},
      } as never);
    },
  });
  const context = {} as never;
  await transport.execute('ui.scroll', { test_id: 'orders', offset_y: 240 }, context);
  await transport.execute('ui.scroll', { test_id: 'orders', delta_y: 120 }, context);
  assert.deepEqual(
    calls.map((call) => [call.offsetY, call.deltaY]),
    [
      [240, undefined],
      [undefined, 120],
    ],
  );
});

test('CDP ui.scroll_to reports a surface that unmounts before the move as SCROLL_SURFACE_MISSING', async () => {
  const page = new CdpWebPage({
    async call(method: string, params: Record<string, unknown> = {}) {
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'target-1' } };
      assert.equal(method, 'Runtime.evaluate');
      const expression = String(params.expression);
      // Measurement still finds the surface; the move's lookup does not (it unmounted).
      if (expression.includes('const box = (el)')) {
        return {
          result: {
            value: {
              surface: { x: 0, y: 0, width: 400, height: 600 },
              viewport: { x: 0, y: 0, width: 400, height: 600 },
              offset: { x: 0, y: 0 },
              targetPresent: true,
              targetBounds: { x: 0, y: 1_000, width: 400, height: 40 },
              occlusions: [],
            },
          },
        };
      }
      return { result: { value: false } };
    },
  } as never);
  const transport = createCdpWebUiTransport({
    async withPage(_input, callback) {
      return callback(page);
    },
  });
  const [adapter] = createStandardUiAdapters({ transport, actions: ['ui.scroll_to'] });
  await assert.rejects(
    adapter!.execute(
      { action: 'ui.scroll_to', surface_test_id: 'orders', target_test_id: 'history' },
      {} as never,
    ),
    (error: unknown) => {
      const coded = error as {
        causeClass?: string;
        code?: string;
        details?: Record<string, unknown>;
      };
      assert.equal(coded.causeClass, 'harness');
      assert.equal(coded.code, 'SCROLL_SURFACE_MISSING');
      assert.equal(coded.details?.backend, 'cdp-web');
      assert.equal(coded.details?.sessionId, 'target-1');
      assert.equal(coded.details?.surfaceTestId, 'orders');
      assert.deepEqual((coded.details?.before as Record<string, unknown>).targetBounds, {
        x: 0,
        y: 1_000,
        width: 400,
        height: 40,
      });
      return true;
    },
  );
});

test('standard UI adapters route ui.scroll_to through the CDP scroll session', async () => {
  assert.ok(STANDARD_UI_ACTIONS.includes('ui.scroll_to'));
  const offsets: Array<{ x: number; y: number }> = [];
  let offsetY = 0;
  const geometry = () => ({
    surface: { x: 0, y: 0, width: 400, height: 600 },
    viewport: { x: 0, y: 0, width: 400, height: 600 },
    offset: { x: 0, y: offsetY },
    targetPresent: true,
    targetBounds: { x: 0, y: 1_000 - offsetY, width: 400, height: 40 },
    occlusions: [{ x: 0, y: 540, width: 400, height: 60 }],
  });
  const transport = createCdpWebUiTransport({
    async withPage(input, callback) {
      assert.equal(input.action, 'ui.scroll_to');
      return callback({
        async scrollSession() {
          return {
            backend: 'cdp-web',
            sessionId: 'target-1',
            measure: async () => geometry(),
            scrollTo: async (offset: { x: number; y: number }) => {
              offsets.push(offset);
              offsetY = offset.y;
            },
          };
        },
      } as never);
    },
  });
  const [adapter] = createStandardUiAdapters({ transport, actions: ['ui.scroll_to'] });
  const result = await adapter!.execute(
    {
      action: 'ui.scroll_to',
      surface_test_id: 'orders',
      target_test_id: 'history',
      align: 'end',
      settle: { timeout_ms: 100, interval_ms: 1 },
    },
    {} as never,
  );
  const output = result.output as Record<string, unknown>;
  // HUD at 540-600 trims the safe viewport to 0-540; align end puts the row bottom at 540.
  assert.deepEqual(offsets, [{ x: 0, y: 500 }]);
  assert.deepEqual(output.safeViewport, { x: 0, y: 0, width: 400, height: 540 });
  assert.deepEqual((output.after as Record<string, unknown>).targetBounds, {
    x: 0,
    y: 500,
    width: 400,
    height: 40,
  });
  assert.equal(output.backend, 'cdp-web');
  assert.equal(output.sessionId, 'target-1');
  assert.equal(output.finalVisible, true);
});

test('runs teardown after a main graph action fails', async () => {
  const tempRoot = await createTempRoot();
  try {
    const recipe = {
      $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
      description: 'Guarantees cleanup even when evidence collection fails.',
      workflow: {
        entry: 'fail-proof',
        teardown: 'cleanup',
        nodes: {
          'fail-proof': {
            action: 'command',
            intent: 'Exercise the failing proof path.',
            cmd: 'node -e "process.exit(7)"',
            next: 'unexpected',
          },
          unexpected: { action: 'end', status: 'pass' },
          cleanup: {
            action: 'command',
            intent: 'Record that cleanup still completed.',
            cmd: "node -e \"require('fs').writeFileSync('cleanup.txt','done')\"",
            next: 'clean',
          },
          clean: { action: 'end', status: 'pass' },
        },
      },
    };
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    });
    const result = await runner.run({
      recipeDocument: recipe,
      artifactsDir: path.join(tempRoot, 'artifacts'),
      projectRoot: tempRoot,
    });
    assert.equal(result.status, 'fail');
    assert.equal(await readFile(path.join(tempRoot, 'cleanup.txt'), 'utf-8'), 'done');
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('runs teardown when an output reference cannot be resolved', async () => {
  const tempRoot = await createTempRoot();
  try {
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    });
    const result = await runner.run({
      recipeDocument: recipeDocument(
        {
          consume: {
            action: 'command',
            intent: 'Use the value produced by the missing step.',
            cmd: '{{outputs.missing.cmd}}',
            next: 'done',
          },
          done: { action: 'end', status: 'pass' },
          cleanup: {
            action: 'command',
            intent: 'Record that cleanup still completed.',
            cmd: "node -e \"require('fs').writeFileSync('cleanup.txt','done')\"",
            next: 'clean',
          },
          clean: { action: 'end', status: 'pass' },
        },
        { teardown: 'cleanup' },
      ),
      artifactsDir: path.join(tempRoot, 'artifacts'),
      projectRoot: tempRoot,
    });
    assert.equal(result.status, 'fail');
    assert.equal(await readFile(path.join(tempRoot, 'cleanup.txt'), 'utf-8'), 'done');
    const trace = (await readJsonFile(result.tracePath)) as Array<{
      nodeId: string;
      ok: boolean;
      error?: string;
    }>;
    assert.match(
      trace[0]?.error ?? '',
      /output \{\{outputs\.missing\.cmd\}\} in node consume is not defined/u,
    );
    assert.deepEqual(
      trace.map(({ nodeId, ok }) => ({ nodeId, ok })),
      [
        { nodeId: 'consume', ok: false },
        { nodeId: 'cleanup', ok: true },
        { nodeId: 'clean', ok: true },
      ],
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('a teardown failure cannot be masked by a passing main graph', async () => {
  const tempRoot = await createTempRoot();
  try {
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    });
    const result = await runner.run({
      recipeDocument: {
        $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
        description: 'Reports teardown failure as the final recipe result.',
        workflow: {
          entry: 'done',
          teardown: 'fail-cleanup',
          nodes: {
            done: { action: 'end', status: 'pass' },
            'fail-cleanup': {
              action: 'command',
              intent: 'Exercise teardown failure precedence.',
              cmd: 'node -e "process.exit(9)"',
              next: 'clean',
            },
            clean: { action: 'end', status: 'pass' },
          },
        },
      },
      artifactsDir: path.join(tempRoot, 'artifacts'),
      projectRoot: tempRoot,
    });
    assert.equal(result.status, 'fail');
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('external recipe roots can call a library recipe with the same filename ref', async () => {
  const tempRoot = await createTempRoot();
  try {
    const libraryRoot = path.join(tempRoot, 'library');
    await mkdir(path.join(libraryRoot, 'recipes'), { recursive: true });
    await writeJsonFile(
      path.join(libraryRoot, 'recipes', 'smoke.recipe.json'),
      recipeDocument({ done: { action: 'end', status: 'pass' } }),
    );
    const recipePath = path.join(tempRoot, 'smoke.recipe.json');
    await writeJsonFile(
      recipePath,
      recipeDocument({
        call: {
          action: 'call',
          intent: 'Run the library smoke recipe.',
          ref: 'smoke',
          next: 'done',
        },
        done: { action: 'end', status: 'pass' },
      }),
    );
    const artifactsDir = path.join(tempRoot, 'artifacts');
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    });
    const result = await runner.run({
      recipePath,
      librarySources: [
        {
          name: 'collision-library',
          root: libraryRoot,
          provenance: { kind: 'library', trust: 'trusted', name: 'collision-library' },
        },
      ],
      artifactsDir,
      projectRoot: tempRoot,
    });
    assert.equal(result.status, 'pass');
    const resolution = (await readJsonFile(path.join(artifactsDir, 'recipe-resolution.json'))) as {
      root?: { ref?: string };
      edges?: Array<{ from?: string; to?: string }>;
    };
    assert.match(resolution.root?.ref ?? '', /^\$root:sha256:[a-f0-9]{64}$/u);
    assert.equal(resolution.edges?.[0]?.to, 'smoke');
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('runs nested parameterized recipes with defaults and explicit falsy overrides', async () => {
  const tempRoot = await createTempRoot();
  try {
    const libraryRoot = path.join(tempRoot, 'library');
    await mkdir(path.join(libraryRoot, 'recipes', 'example'), { recursive: true });
    await writeJsonFile(
      path.join(libraryRoot, 'recipes', 'example', 'write.recipe.json'),
      recipeDocument(
        {
          write: {
            action: 'command',
            intent: 'Write the resolved recipe parameters.',
            cmd: "printf '%s:%s' '{{params.text}}' '{{params.enabled}}' > '{{params.path}}'",
            next: 'done',
          },
          done: { action: 'end', status: 'pass' },
        },
        {
          paramsSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path: { type: 'string', default: 'default.txt' },
              text: { type: 'string', default: 'hello' },
              enabled: { type: 'boolean', default: true },
            },
          },
        },
      ),
    );
    await writeJsonFile(
      path.join(libraryRoot, 'recipes', 'example', 'parent.recipe.json'),
      recipeDocument({
        'call-default': {
          action: 'call',
          intent: 'Run the child recipe with defaults.',
          ref: 'example.write',
          next: 'call-overrides',
        },
        'call-overrides': {
          action: 'call',
          intent: 'Run the child recipe with explicit falsy values.',
          ref: 'example.write',
          params: { path: 'override.txt', text: '', enabled: false },
          next: 'done',
        },
        done: { action: 'end', status: 'pass' },
      }),
    );
    await writeJsonFile(
      path.join(libraryRoot, 'recipes', 'unrelated.recipe.json'),
      recipeDocument({
        unused: {
          action: 'another-platform.action',
          intent: 'Remain available to another runner without blocking this recipe.',
          next: 'done',
        },
        done: { action: 'end', status: 'pass' },
      }),
    );

    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    });
    const artifactsDir = path.join(tempRoot, 'artifacts');
    const result = await runner.run({
      recipeDocument: recipeDocument({
        'call-parent': {
          action: 'call',
          intent: 'Run the composed parent recipe.',
          ref: 'example.parent',
          next: 'done',
        },
        done: { action: 'end', status: 'pass' },
      }),
      librarySources: [
        {
          name: 'test-library',
          root: libraryRoot,
          provenance: {
            kind: 'library',
            trust: 'trusted',
            name: 'test-library',
          },
        },
      ],
      artifactsDir,
      projectRoot: tempRoot,
    });

    assert.equal(result.status, 'pass');
    assert.equal(await readFile(path.join(tempRoot, 'default.txt'), 'utf-8'), 'hello:true');
    assert.equal(await readFile(path.join(tempRoot, 'override.txt'), 'utf-8'), ':false');
    const trace = (await readJsonFile(result.tracePath)) as Array<{
      nodeId?: string;
      recipe?: { ref?: string; digest?: string; source?: string; file?: string };
    }>;
    assert.ok(trace.some((entry) => entry.nodeId === 'call-parent/call-default/write'));
    assert.ok(trace.some((entry) => entry.nodeId === 'call-parent/call-overrides/write'));
    assert.deepEqual(trace.find((entry) => entry.nodeId === 'call-parent')?.recipe, {
      ref: 'example.parent',
      digest: trace.find((entry) => entry.nodeId === 'call-parent')?.recipe?.digest,
      source: 'test-library',
      file: 'recipes/example/parent.recipe.json',
    });
    assert.match(
      trace.find((entry) => entry.nodeId === 'call-parent')?.recipe?.digest ?? '',
      /^sha256:[a-f0-9]{64}$/u,
    );
    const resolution = (await readJsonFile(path.join(artifactsDir, 'recipe-resolution.json'))) as {
      dependencies?: unknown[];
      edges?: unknown[];
    };
    assert.equal(resolution.dependencies?.length, 2);
    assert.equal(resolution.edges?.length, 3);
    assert.equal(
      (await listRelativeFiles(artifactsDir)).filter((entry) =>
        entry.startsWith('resolved-recipes/'),
      ).length,
      2,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('preserves typed parent outputs across recipe call parameters', async () => {
  const tempRoot = await createTempRoot();
  try {
    const libraryRoot = path.join(tempRoot, 'library');
    await mkdir(path.join(libraryRoot, 'recipes', 'example'), { recursive: true });
    await writeJsonFile(
      path.join(libraryRoot, 'recipes', 'example', 'consume.recipe.json'),
      recipeDocument(
        {
          consume: {
            action: 'demo.consume',
            intent: 'Use the count produced by the parent recipe.',
            count: '{{params.count}}',
            next: 'done',
          },
          done: { action: 'end', status: 'pass' },
        },
        {
          paramsSchema: {
            type: 'object',
            properties: { count: { type: 'integer' } },
            required: ['count'],
            additionalProperties: false,
          },
        },
      ),
    );
    const actionManifest: RecipeActionManifestDocument = withTestSchemas({
      ...testManifest(['call', 'end']),
      actions: {
        ...testManifest(['call', 'end']).actions,
        'demo.produce': testAction('demo.produce', {
          description: 'Produce a typed count.',
          schema: { type: 'object', additionalProperties: false },
        }),
        'demo.consume': testAction('demo.consume', {
          description: 'Consume a typed count.',
          schema: {
            type: 'object',
            properties: { count: { type: 'integer' } },
            required: ['count'],
            additionalProperties: false,
          },
          examples: [
            {
              action: 'demo.consume',
              intent: 'Consume the typed test count.',
              count: 1,
              next: 'done',
            },
          ],
        }),
      },
    });
    let consumed: unknown;
    const runner = createRecipeRunner({
      actionManifest,
      adapters: [
        defineActionHandler({
          action: 'demo.produce',
          async execute() {
            return { output: { count: 7 } };
          },
        }),
        defineActionHandler({
          action: 'demo.consume',
          async execute(node) {
            consumed = node.count;
            return { output: { count: node.count } };
          },
        }),
      ],
    });
    const document = recipeDocument({
      produce: {
        action: 'demo.produce',
        intent: 'Produce the count needed by the child recipe.',
        next: 'consume',
      },
      consume: {
        action: 'call',
        intent: 'Reuse the typed count consumer.',
        ref: 'example.consume',
        params: { count: '{{outputs.produce.count}}' },
        next: 'done',
      },
      done: { action: 'end', status: 'pass' },
    });
    const request = {
      recipeDocument: document,
      librarySources: [
        {
          name: 'typed-output-library',
          root: libraryRoot,
          provenance: {
            kind: 'library' as const,
            trust: 'trusted' as const,
            name: 'typed-output-library',
          },
        },
      ],
      artifactsDir: path.join(tempRoot, 'artifacts'),
      projectRoot: tempRoot,
    };
    await runner.preflight(request);
    const result = await runner.run(request);
    assert.equal(result.status, 'pass');
    assert.equal(consumed, 7);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('rejects action values whose resolved output violates the manifest schema', async () => {
  const tempRoot = await createTempRoot();
  try {
    let consumed = false;
    const actionManifest: RecipeActionManifestDocument = withTestSchemas({
      ...testManifest(['end']),
      actions: {
        ...testManifest(['end']).actions,
        'demo.produce': testAction('demo.produce', {
          schema: { type: 'object', additionalProperties: false },
        }),
        'demo.consume': testAction('demo.consume', {
          schema: {
            type: 'object',
            properties: { count: { type: 'integer' } },
            required: ['count'],
            additionalProperties: false,
          },
          examples: [
            {
              action: 'demo.consume',
              intent: 'Consume the typed test count.',
              count: 1,
              next: 'done',
            },
          ],
        }),
      },
    });
    const runner = createRecipeRunner({
      actionManifest,
      adapters: [
        defineActionHandler({
          action: 'demo.produce',
          async execute() {
            return { output: { count: 'seven' } };
          },
        }),
        defineActionHandler({
          action: 'demo.consume',
          async execute() {
            consumed = true;
            return {};
          },
        }),
      ],
    });
    const result = await runner.run({
      recipeDocument: recipeDocument({
        produce: {
          action: 'demo.produce',
          intent: 'Produce a value for the next step.',
          next: 'consume',
        },
        consume: {
          action: 'demo.consume',
          intent: 'Use the produced count.',
          count: '{{outputs.produce.count}}',
          next: 'done',
        },
        done: { action: 'end', status: 'pass' },
      }),
      artifactsDir: path.join(tempRoot, 'artifacts'),
      projectRoot: tempRoot,
    });
    assert.equal(result.status, 'fail');
    assert.equal(consumed, false);
    const trace = (await readJsonFile(result.tracePath)) as Array<{ error?: string }>;
    assert.match(trace.at(-1)?.error ?? '', /invalid_param_value_type/u);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('rejects resolved action values that violate the active adapter schema', async () => {
  const tempRoot = await createTempRoot();
  try {
    let consumed = false;
    const actionManifest: RecipeActionManifestDocument = withTestSchemas({
      ...testManifest(['end']),
      actions: {
        ...testManifest(['end']).actions,
        'demo.produce': testAction('demo.produce', {
          schema: { type: 'object', additionalProperties: false },
        }),
        'demo.consume': testAction('demo.consume', {
          adapters: ['android'],
          schema: {
            type: 'object',
            properties: {
              path: {
                type: 'array',
                items: { type: 'object', additionalProperties: true },
              },
            },
            required: ['path'],
            additionalProperties: false,
          },
          adapter_schemas: {
            android: {
              type: 'object',
              properties: {
                path: {
                  type: 'array',
                  items: { type: 'object', additionalProperties: true },
                  maxItems: 1,
                },
              },
              additionalProperties: true,
            },
          },
          examples: [
            {
              action: 'demo.consume',
              intent: 'Consume the native test path.',
              path: [{ x: 20, y: 0 }],
              next: 'done',
            },
          ],
        }),
      },
    });
    const runner = createRecipeRunner({
      actionManifest,
      adapters: [
        defineActionHandler({
          action: 'demo.produce',
          async execute() {
            return {
              output: {
                path: [
                  { x: 20, y: 0 },
                  { x: 40, y: 10 },
                ],
              },
            };
          },
        }),
        defineActionHandler({
          action: 'demo.consume',
          async execute() {
            consumed = true;
            return {};
          },
        }),
      ],
    });
    const result = await runner.run({
      recipeDocument: recipeDocument({
        produce: {
          action: 'demo.produce',
          intent: 'Produce a path for the next step.',
          next: 'consume',
        },
        consume: {
          action: 'demo.consume',
          intent: 'Use the produced path.',
          path: '{{outputs.produce.path}}',
          next: 'done',
        },
        done: { action: 'end', status: 'pass' },
      }),
      adapter: 'android',
      artifactsDir: path.join(tempRoot, 'artifacts'),
      projectRoot: tempRoot,
    });
    assert.equal(result.status, 'fail');
    assert.equal(consumed, false);
    const trace = (await readJsonFile(result.tracePath)) as Array<{ error?: string }>;
    assert.match(trace.at(-1)?.error ?? '', /action_params_not_supported_by_adapter/u);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('preserves raw action outputs that happen to contain phases', () => {
  const result = { phases: ['queued', 'confirmed'], transactionId: 'tx-1' };
  assert.deepEqual(normalizeUiTransportResult(result), { output: result });
});

test('preflight rejects resolved enabled waits in roots and calls before setup', async () => {
  const tempRoot = await createTempRoot();
  try {
    const libraryRoot = path.join(tempRoot, 'library');
    await mkdir(path.join(libraryRoot, 'recipes'), { recursive: true });
    const nodes = {
      setup: {
        action: 'command',
        cmd: 'printf setup',
        intent: 'Set up only after preflight.',
        next: 'observe',
      },
      observe: {
        action: 'ui.wait_for',
        selector: '#submit',
        expected: '{{params.expected}}',
        enabled: true,
        intent: 'Observe the submit control.',
        next: 'done',
      },
      done: { action: 'end', status: 'pass' },
    };
    const child = recipeDocument(nodes, {
      paramsSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { expected: { type: 'string', default: 'hidden' } },
      },
    });
    await writeJsonFile(path.join(libraryRoot, 'recipes', 'child.recipe.json'), child);
    const manifest = testManifest([...Object.keys(coreActionManifest.actions), 'ui.wait_for']);
    manifest.actions['ui.wait_for'] = testAction('ui.wait_for', {
      schema: {
        type: 'object',
        properties: { selector: stringParam, expected: stringParam, enabled: { type: 'boolean' } },
        additionalProperties: false,
      },
    });
    let effects = 0;
    const runner = createRecipeRunner({
      actionManifest: manifest,
      adapters: [
        ...createStandardCoreAdapters().map((adapter) =>
          adapter.action === 'command'
            ? {
                ...adapter,
                async execute() {
                  effects += 1;
                  return { ok: true };
                },
              }
            : adapter,
        ),
        ...createStandardUiAdapters({
          async execute() {
            effects += 1;
            return { matched: true };
          },
        }).filter((adapter) => adapter.action === 'ui.wait_for'),
      ],
    });
    const request = {
      projectRoot: tempRoot,
      artifactsDir: path.join(tempRoot, 'artifacts'),
      librarySources: [{ root: libraryRoot }],
    };
    await assert.rejects(
      runner.preflight({ ...request, recipeDocument: child }),
      /Enabled waits require explicit expected/u,
    );
    await assert.rejects(
      runner.run({ ...request, recipeDocument: child }),
      /Enabled waits require explicit expected/u,
    );
    const parent = recipeDocument({
      setup: { ...nodes.setup, next: 'call' },
      call: {
        action: 'call',
        ref: 'child',
        params: {},
        intent: 'Call the parameterized observation.',
        next: 'done',
      },
      done: nodes.done,
    });
    await assert.rejects(
      runner.preflight({ ...request, recipeDocument: parent }),
      /Enabled waits require explicit expected/u,
    );
    await runner.preflight({ ...request, recipeDocument: child, params: { expected: 'present' } });
    await runner.preflight({
      ...request,
      recipeDocument: recipeDocument({
        ...nodes,
        observe: { ...nodes.observe, expected: '{{outputs.setup.expected}}' },
      }),
    });
    assert.equal(effects, 0);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('rejects invalid nested call parameters during preflight', async () => {
  const tempRoot = await createTempRoot();
  try {
    const libraryRoot = path.join(tempRoot, 'library');
    await mkdir(path.join(libraryRoot, 'recipes'), { recursive: true });
    await writeJsonFile(
      path.join(libraryRoot, 'recipes', 'child.recipe.json'),
      recipeDocument(
        {
          done: { action: 'end', status: 'pass' },
        },
        {
          paramsSchema: {
            type: 'object',
            properties: { count: { type: 'integer' } },
            required: ['count'],
            additionalProperties: false,
          },
        },
      ),
    );
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    });
    await assert.rejects(
      runner.preflight({
        recipeDocument: recipeDocument({
          child: {
            action: 'call',
            intent: 'Reuse the typed child recipe.',
            ref: 'child',
            params: { count: 'seven' },
            next: 'done',
          },
          done: { action: 'end', status: 'pass' },
        }),
        librarySources: [{ root: libraryRoot }],
        artifactsDir: path.join(tempRoot, 'artifacts'),
        projectRoot: tempRoot,
      }),
      (error: unknown) =>
        error instanceof Error &&
        'code' in error &&
        error.code === 'RECIPE_PARAMS_INVALID' &&
        /params\.count/u.test(error.message),
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('rejects recipe call cycles before running actions', async () => {
  const tempRoot = await createTempRoot();
  try {
    const libraryRoot = path.join(tempRoot, 'library');
    await mkdir(path.join(libraryRoot, 'recipes'), { recursive: true });
    for (const [ref, target] of [
      ['a', 'b'],
      ['b', 'a'],
    ]) {
      await writeJsonFile(
        path.join(libraryRoot, 'recipes', `${ref}.recipe.json`),
        recipeDocument({
          call: {
            action: 'call',
            intent: `Call recipe ${target}.`,
            ref: target,
            next: 'done',
          },
          done: { action: 'end', status: 'pass' },
        }),
      );
    }
    let actionRuns = 0;
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters().map((adapter) =>
        adapter.action === 'wait'
          ? {
              ...adapter,
              async execute(node, context) {
                actionRuns += 1;
                return adapter.execute(node, context);
              },
            }
          : adapter,
      ),
    });
    await assert.rejects(
      runner.preflight({
        recipeDocument: recipeDocument({
          call: {
            action: 'call',
            intent: 'Enter the cyclic dependency graph.',
            ref: 'a',
            next: 'done',
          },
          done: { action: 'end', status: 'pass' },
        }),
        librarySources: [
          {
            name: 'cycle-library',
            root: libraryRoot,
            provenance: { kind: 'library', trust: 'trusted', name: 'cycle-library' },
          },
        ],
        artifactsDir: path.join(tempRoot, 'artifacts'),
        projectRoot: tempRoot,
      }),
      /cycle detected/u,
    );
    assert.equal(actionRuns, 0);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('rejects depth overflow and invalid nested parameters before side effects', async () => {
  const tempRoot = await createTempRoot();
  try {
    const libraryRoot = path.join(tempRoot, 'library');
    await mkdir(path.join(libraryRoot, 'recipes'), { recursive: true });
    for (let level = 1; level <= 8; level += 1) {
      await writeJsonFile(
        path.join(libraryRoot, 'recipes', `level-${level}.recipe.json`),
        recipeDocument(
          level === 8
            ? { done: { action: 'end', status: 'pass' } }
            : {
                call: {
                  action: 'call',
                  intent: `Call recipe level ${level + 1}.`,
                  ref: `level-${level + 1}`,
                  next: 'done',
                },
                done: { action: 'end', status: 'pass' },
              },
        ),
      );
    }
    await writeJsonFile(
      path.join(libraryRoot, 'recipes', 'required.recipe.json'),
      recipeDocument(
        { done: { action: 'end', status: 'pass' } },
        {
          paramsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['value'],
            properties: { value: { type: 'string' } },
          },
        },
      ),
    );

    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    });
    const source = {
      name: 'preflight-library',
      root: libraryRoot,
      provenance: { kind: 'library' as const, trust: 'trusted' as const },
    };
    const rootCalling = (ref: string, beforeCall = false) =>
      recipeDocument(
        {
          ...(beforeCall
            ? {
                write: {
                  action: 'command',
                  intent: 'Create a marker only after composition preflight succeeds.',
                  cmd: 'touch should-not-run.txt',
                  next: 'call',
                },
              }
            : {}),
          call: { action: 'call', intent: `Call ${ref}.`, ref, next: 'done' },
          done: { action: 'end', status: 'pass' },
        },
        { entry: beforeCall ? 'write' : 'call' },
      );

    await runner.preflight({
      recipeDocument: rootCalling('level-2'),
      librarySources: [source],
      artifactsDir: path.join(tempRoot, 'accepted-artifacts'),
      projectRoot: tempRoot,
    });
    await assert.rejects(
      runner.run({
        recipeDocument: rootCalling('level-1', true),
        librarySources: [source],
        artifactsDir: path.join(tempRoot, 'depth-artifacts'),
        projectRoot: tempRoot,
      }),
      (error: unknown) =>
        error instanceof Error && 'code' in error && error.code === 'RECIPE_CALL_DEPTH_EXCEEDED',
    );
    await assert.rejects(
      runner.run({
        recipeDocument: rootCalling('required', true),
        librarySources: [source],
        artifactsDir: path.join(tempRoot, 'params-artifacts'),
        projectRoot: tempRoot,
      }),
      (error: unknown) =>
        error instanceof Error && 'code' in error && error.code === 'RECIPE_PARAMS_INVALID',
    );
    assert.ok(!(await readdir(tempRoot)).includes('should-not-run.txt'));
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('routes from declared result cases and ignores adapter-owned status or destinations', async () => {
  const tempRoot = await createTempRoot();
  try {
    const actionManifest: RecipeActionManifestDocument = {
      ...coreActionManifest,
      actions: {
        ...coreActionManifest.actions,
        'example.route': testAction('example.route', {
          description: 'Return a semantic result case.',
          schema: { type: 'object', additionalProperties: false },
          result_cases: ['match'],
        }),
      },
    };
    const runner = createRecipeRunner({
      actionManifest,
      adapters: [
        ...createStandardCoreAdapters(),
        defineActionHandler({
          action: 'example.route',
          source: { kind: 'bundled', trust: 'trusted', name: 'recipe harness test' },
          async execute() {
            return { case: 'match', status: 'fail', next: 'wrong' } as never;
          },
        }),
      ],
    });
    const result = await runner.run({
      recipeDocument: recipeDocument({
        route: {
          action: 'example.route',
          intent: 'Select the path from the observed semantic case.',
          cases: { match: 'right' },
          default: 'wrong',
        },
        right: { action: 'end', status: 'pass' },
        wrong: { action: 'end', status: 'fail' },
      }),
      artifactsDir: path.join(tempRoot, 'artifacts'),
      projectRoot: tempRoot,
    });
    assert.equal(result.status, 'pass');
    const trace = (await readJsonFile(result.tracePath)) as Array<{ nodeId?: string }>;
    assert.deepEqual(
      trace.map((entry) => entry.nodeId),
      ['route', 'right'],
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('switch routes on resolved string parameters without exposing runtime internals', async () => {
  const tempRoot = await createTempRoot();
  try {
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    });
    const result = await runner.run({
      recipeDocument: recipeDocument(
        {
          choose: {
            action: 'switch',
            value: '{{params.mode}}',
            equals: 'background_resume',
            intent: 'Choose the requested lifecycle preparation path.',
            cases: { match: 'background' },
            default: 'warm',
          },
          background: { action: 'end', status: 'pass' },
          warm: { action: 'end', status: 'fail' },
        },
        {
          paramsSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              mode: {
                type: 'string',
                enum: ['warm', 'background_resume'],
                default: 'warm',
              },
            },
          },
        },
      ),
      params: { mode: 'background_resume' },
      artifactsDir: path.join(tempRoot, 'artifacts'),
      projectRoot: tempRoot,
    });
    assert.equal(result.status, 'pass');
    const trace = (await readJsonFile(result.tracePath)) as Array<{
      nodeId?: string;
      case?: string;
      output?: unknown;
    }>;
    assert.deepEqual(
      trace.map((entry) => entry.nodeId),
      ['choose', 'background'],
    );
    assert.equal(trace[0]?.case, 'match');
    assert.deepEqual(trace[0]?.output, {
      matched: true,
      value: 'background_resume',
      expected: 'background_resume',
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('supports the documented v1 assertion operators', async () => {
  const tempRoot = await createTempRoot();
  try {
    await writeJsonFile(path.join(tempRoot, 'subject.json'), {
      count: 3,
      name: 'alpha',
      tags: ['red', 'blue'],
      nested: { ok: true },
    });
    const recipe = recipeDocument({
      'assert-subject': {
        action: 'assert_json',
        intent: 'Verify the subject JSON satisfies all documented assertion operators.',
        path: 'subject.json',
        assert: {
          all: [
            { path: '$.count', operator: 'gte', value: 3 },
            { path: '$.count', operator: 'lte', value: 3 },
            { path: '$.name', operator: 'matches', value: '^alp' },
            { path: '$.tags', operator: 'contains', value: 'red' },
            { path: '$.tags', operator: 'length_eq', value: 2 },
            { path: '$.nested', operator: 'deep_eq', value: { ok: true } },
            { path: '$.missing', operator: 'falsy' },
          ],
        },
        next: 'done',
      },
      done: { action: 'end', status: 'pass' },
    });
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    });
    const result = await runner.run({
      recipeDocument: recipe,
      artifactsDir: path.join(tempRoot, 'artifacts'),
      projectRoot: tempRoot,
    });
    assert.equal(result.status, 'pass');
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('fails fast for missing manifest declarations and missing adapter implementations', () => {
  const echoAdapter = defineActionHandler({
    action: 'example.echo',
    async execute(node) {
      return { output: { message: node.message } };
    },
  });
  const customManifest: RecipeActionManifestDocument = {
    ...testManifest(['end']),
    actions: {
      ...testManifest(['end']).actions,
      'example.echo': testAction('example.echo', {
        description: 'Echo a test message.',
        schema: {
          type: 'object',
          properties: { message: { type: 'string' } },
          additionalProperties: false,
        },
      }),
    },
  };

  assert.throws(
    () =>
      createRecipeRunner({
        actionManifest: testManifest(['end']),
        adapters: [echoAdapter],
      }),
    /not declared/,
  );
  assert.throws(
    () => createRecipeRunner({ actionManifest: customManifest, adapters: [] }),
    /no registered adapter/,
  );
  assert.doesNotThrow(() =>
    createRecipeRunner({ actionManifest: customManifest, adapters: [echoAdapter] }),
  );
});

test('official registry membership does not enable an action absent from the manifest allowlist', () => {
  assert.throws(
    () =>
      createRecipeRunner({
        actionManifest: testManifest(['end']),
        adapters: createStandardCoreAdapters({ actions: ['command', 'end'] }),
      }),
    /Adapter command is not declared by the recipe action manifest/u,
  );
});

test('writes failure trace and summary with a non-pass result', async () => {
  const tempRoot = await createTempRoot();
  try {
    const recipe = recipeDocument({
      run: {
        action: 'command',
        intent: 'Run a command that exits non-zero to prove failure artifacts.',
        cmd: 'node -e "process.exit(7)"',
        next: 'done',
      },
      done: { action: 'end', status: 'pass' },
    });
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    });
    const result = await runner.run({
      recipeDocument: recipe,
      artifactsDir: path.join(tempRoot, 'artifacts'),
      projectRoot: tempRoot,
    });
    assert.equal(result.status, 'fail');
    const summary = await readJsonFile(result.summaryPath);
    const trace = await readJsonFile(result.tracePath);
    assert.equal((summary as { status?: string; failed?: number }).status, 'fail');
    assert.equal((summary as { status?: string; failed?: number }).failed, 1);
    assert.ok(Array.isArray(trace));
    assert.equal((trace[0] as { ok?: boolean }).ok, false);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('runs and validates recipes through the harness CLI entrypoint', async () => {
  const tempRoot = await createTempRoot();
  try {
    const recipe = createSmokeRecipe();
    const recipePath = path.join(tempRoot, 'recipe.json');
    const manifestPath = path.join(tempRoot, 'action-manifest.json');
    const artifactsDir = path.join(tempRoot, 'artifacts');
    await writeJsonFile(recipePath, recipe);
    await writeJsonFile(manifestPath, coreActionManifest);

    const runOutput = await captureConsoleLog(() =>
      runRecipeRunnerCli([
        'run',
        recipePath,
        '--artifacts-dir',
        artifactsDir,
        '--action-manifest',
        manifestPath,
        '--project-root',
        tempRoot,
        '--json',
      ]),
    );
    assert.match(runOutput, /"status": "pass"/);
    assert.ok((await listRelativeFiles(artifactsDir)).includes('artifact-manifest.json'));

    const validateOutput = await captureConsoleLog(() =>
      runRecipeRunnerCli([
        'validate',
        recipePath,
        '--action-manifest',
        manifestPath,
        '--artifact-dir',
        artifactsDir,
        '--json',
      ]),
    );
    assert.match(validateOutput, /"status": "valid"/);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('validates composed artifact packages from their retained dependency graph', async () => {
  const tempRoot = await createTempRoot();
  try {
    const libraryRoot = path.join(tempRoot, 'recipe-library');
    const recipePath = path.join(tempRoot, 'recipe.json');
    const manifestPath = path.join(tempRoot, 'action-manifest.json');
    const artifactsDir = path.join(tempRoot, 'artifacts');
    await writeJsonFile(
      path.join(libraryRoot, 'recipes/team/nested.recipe.json'),
      recipeDocument(
        { done: { action: 'end', status: 'pass' } },
        {
          description: 'Provides a retained nested dependency.',
          paramsSchema: {
            type: 'object',
            properties: { market: { type: 'string' } },
            required: ['market'],
            additionalProperties: false,
          },
        },
      ),
    );
    await writeJsonFile(
      recipePath,
      recipeDocument(
        {
          nested: {
            action: 'call',
            ref: 'team.nested',
            params: { market: '{{params.market}}' },
            intent: 'Run the retained dependency.',
            next: 'done',
          },
          done: { action: 'end', status: 'pass' },
        },
        {
          paramsSchema: {
            type: 'object',
            properties: { market: { type: 'string' } },
            required: ['market'],
            additionalProperties: false,
          },
        },
      ),
    );
    await writeJsonFile(manifestPath, coreActionManifest);

    await runRecipeRunnerCli([
      'run',
      recipePath,
      'market=BTC',
      '--artifacts-dir',
      artifactsDir,
      '--action-manifest',
      manifestPath,
      '--project-root',
      tempRoot,
      '--json',
    ]);

    const result = await validateRecipeCliInput({
      recipePath,
      actionManifestPath: manifestPath,
      artifactDir: artifactsDir,
      baseDir: tempRoot,
    });
    assert.equal(result.status, 'valid');
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('validate resolves canonical adapter-specific recipe dependencies', async () => {
  const tempRoot = await createTempRoot();
  try {
    const libraryRoot = path.join(tempRoot, 'library');
    const recipePath = path.join(tempRoot, 'recipe.json');
    const manifestPath = path.join(tempRoot, 'action-manifest.json');
    await writeJsonFile(
      path.join(libraryRoot, 'recipes/mobile/demo/nested.recipe.json'),
      recipeDocument(
        { done: { action: 'end', status: 'pass' } },
        { description: 'Provides a mobile-only nested dependency.' },
      ),
    );
    await writeJsonFile(
      recipePath,
      recipeDocument({
        nested: {
          action: 'call',
          ref: 'demo.nested',
          intent: 'Validate the mobile dependency.',
          next: 'done',
        },
        done: { action: 'end', status: 'pass' },
      }),
    );
    await writeJsonFile(manifestPath, coreActionManifest);

    const output = await captureConsoleLog(() =>
      runRecipeRunnerCli([
        'validate',
        recipePath,
        '--action-manifest',
        manifestPath,
        '--adapter',
        'mobile',
        '--library',
        `team=${libraryRoot}`,
        '--json',
      ]),
    );
    assert.match(output, /"status": "valid"/u);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('validate reports adapter declaration conflicts with recovery guidance', async () => {
  const tempRoot = await createTempRoot();
  const originalExitCode = process.exitCode;
  try {
    const libraryRoot = path.join(tempRoot, 'library');
    const recipePath = path.join(tempRoot, 'recipe.json');
    await writeJsonFile(recipePath, recipeDocument({ done: { action: 'end', status: 'pass' } }));
    await writeJsonFile(
      path.join(libraryRoot, 'recipes/mobile/demo/check.mobile.recipe.json'),
      recipeDocument({ done: { action: 'end', status: 'pass' } }),
    );
    process.exitCode = undefined;

    const output = await captureConsoleError(() =>
      runRecipeRunnerCli([
        'validate',
        recipePath,
        '--adapter',
        'mobile',
        '--library',
        `team=${libraryRoot}`,
      ]),
    );
    assert.match(output, /Error \[RECIPE_LIBRARY_ADAPTER_DECLARATION_CONFLICT\]/u);
    assert.match(output, /Next: declare the adapter once using recipes\/<adapter>\//u);
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = originalExitCode;
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('validate reports escaping library symlinks with trust refusal guidance', async () => {
  const tempRoot = await createTempRoot();
  const outsideRoot = await createTempRoot();
  const originalExitCode = process.exitCode;
  try {
    const libraryRoot = path.join(tempRoot, 'library');
    const recipePath = path.join(tempRoot, 'recipe.json');
    const outsideRecipePath = path.join(outsideRoot, 'outside.recipe.json');
    await writeJsonFile(recipePath, recipeDocument({ done: { action: 'end', status: 'pass' } }));
    await writeJsonFile(
      outsideRecipePath,
      recipeDocument({ done: { action: 'end', status: 'pass' } }),
    );
    await mkdir(path.join(libraryRoot, 'recipes'), { recursive: true });
    await symlink(outsideRecipePath, path.join(libraryRoot, 'recipes/linked.recipe.json'));
    process.exitCode = undefined;

    const output = await captureConsoleError(() =>
      runRecipeRunnerCli(['validate', recipePath, '--library', `team=${libraryRoot}`]),
    );
    assert.match(output, /Error \[RECIPE_SOURCE_INVALID\]/u);
    assert.match(output, /Next: move the file inside the library root/u);
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = originalExitCode;
    await rm(tempRoot, { recursive: true, force: true });
    await rm(outsideRoot, { recursive: true, force: true });
  }
});

test('CLI discovers, describes, and runs a parameterized library recipe by id', async () => {
  const tempRoot = await createTempRoot();
  try {
    const libraryRoot = path.join(tempRoot, 'library');
    const shadowLibraryRoot = path.join(tempRoot, 'shadow-library');
    const recipePath = path.join(libraryRoot, 'recipes/demo/check.recipe.json');
    const manifestPath = path.join(tempRoot, 'action-manifest.json');
    const artifactsDir = path.join(tempRoot, 'artifacts');
    await writeJsonFile(recipePath, {
      ...recipeDocument(
        {
          check: {
            action: 'wait',
            ms: '{{params.delay}}',
            intent: 'Check the explicit recipe parameter.',
            next: 'done',
          },
          done: { action: 'end', status: 'pass' },
        },
        {
          description: 'Proves direct library execution and parameter overrides.',
          paramsSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              delay: {
                type: 'integer',
                default: 1,
                description: 'Wait duration in milliseconds',
              },
            },
          },
        },
      ),
      title: 'Parameterized check',
    });
    await writeJsonFile(
      path.join(shadowLibraryRoot, 'recipes/demo/check.recipe.json'),
      await readJsonFile(recipePath),
    );
    await writeJsonFile(manifestPath, coreActionManifest);

    const listOutput = await captureConsoleLog(() =>
      runRecipeRunnerCli([
        'run',
        '--list',
        '--library',
        `team=${libraryRoot}`,
        '--library',
        `personal=${shadowLibraryRoot}`,
        '--json',
      ]),
    );
    assert.match(listOutput, /"ref": "demo\.check"/);
    assert.match(listOutput, /"default": 1/);
    assert.match(listOutput, /"shadows": \[\s*"personal"\s*\]/);

    const humanListOutput = await captureConsoleLog(() =>
      runRecipeRunnerCli([
        'run',
        '--list',
        '--library',
        `team=${libraryRoot}`,
        '--library',
        `personal=${shadowLibraryRoot}`,
      ]),
    );
    assert.match(humanListOutput, /demo\.check.*\(shadows: personal\)/);

    const describeOutput = await captureConsoleLog(() =>
      runRecipeRunnerCli([
        'run',
        'demo.check',
        '--describe',
        '--library',
        `team=${libraryRoot}`,
        '--json',
      ]),
    );
    assert.match(describeOutput, /"title": "Parameterized check"/);
    assert.match(describeOutput, /"name": "delay"/);

    const runOutput = await captureConsoleLog(() =>
      runRecipeRunnerCli([
        'run',
        'demo.check',
        'delay=0',
        '--library',
        `team=${libraryRoot}`,
        '--artifacts-dir',
        artifactsDir,
        '--action-manifest',
        manifestPath,
        '--project-root',
        tempRoot,
        '--json',
      ]),
    );
    assert.match(runOutput, /"status": "pass"/);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('CLI rejects proof-window video mode until focused clips are implemented', async () => {
  const tempRoot = await createTempRoot();
  try {
    const recipePath = path.join(tempRoot, 'recipe.json');
    const manifestPath = path.join(tempRoot, 'action-manifest.json');
    await writeJsonFile(recipePath, createSmokeRecipe());
    await writeJsonFile(manifestPath, coreActionManifest);

    await assert.rejects(
      () =>
        runRecipeRunnerCli([
          'run',
          recipePath,
          '--artifacts-dir',
          path.join(tempRoot, 'artifacts'),
          '--action-manifest',
          manifestPath,
          '--record-video',
          'proof-window',
        ]),
      /proof-window is reserved for future focused clips/,
    );
    await assert.rejects(
      () =>
        runRecipeRunnerCli([
          'run',
          recipePath,
          '--artifacts-dir',
          path.join(tempRoot, 'artifacts'),
          '--action-manifest',
          manifestPath,
          '--record-video',
          'proof_window',
        ]),
      /proof-window is reserved for future focused clips/,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('CLI accepts only webp or png evidence stills', async () => {
  const tempRoot = await createTempRoot();
  try {
    const recipePath = path.join(tempRoot, 'recipe.json');
    const manifestPath = path.join(tempRoot, 'action-manifest.json');
    await writeJsonFile(recipePath, createSmokeRecipe());
    await writeJsonFile(manifestPath, coreActionManifest);

    await assert.rejects(
      () =>
        runRecipeRunnerCli([
          'run',
          recipePath,
          '--artifacts-dir',
          path.join(tempRoot, 'artifacts'),
          '--action-manifest',
          manifestPath,
          '--record-video',
          '--record-still-format',
          'gif',
        ]),
      /--record-still-format must be webp or png/,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('reports missing artifact manifests as validation findings instead of file errors', async () => {
  const tempRoot = await createTempRoot();
  try {
    const recipe = recipeDocument(
      { done: { action: 'end', status: 'pass' } },
      { description: 'Exercises optional artifact-manifest validation.' },
    );
    const artifactsDir = path.join(tempRoot, 'artifacts');
    await writeJsonFile(path.join(tempRoot, 'recipe.json'), recipe);
    await writeJsonFile(path.join(artifactsDir, 'recipe.json'), recipe);

    const result = await validateRecipeCliInput({
      recipePath: 'recipe.json',
      artifactDir: 'artifacts',
      baseDir: tempRoot,
    });

    assert.equal(result.status, 'invalid');
    assert.ok(
      result.findings.some((finding) => finding.code === 'artifact_package.missing_manifest'),
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('runs official UI adapters through a runner-provided transport', async () => {
  const tempRoot = await createTempRoot();
  try {
    const manifest = testManifest(['ui.press', 'app.hud', 'end']);
    const calls: string[] = [];
    const hudPayloads: Record<string, unknown>[] = [];
    const transport: UiActionTransport = {
      async execute(action, node, context) {
        calls.push(`${context.nodeId}:${action}`);
        if (action === 'app.hud') hudPayloads.push(node);
        return { action, selector: node.selector ?? null };
      },
    };
    const recipe = {
      ...recipeDocument(
        {
          'press-buy': {
            action: 'ui.press',
            intent: 'Open the purchase path for the selected asset.',
            note: 'Artifact note that must not become HUD text',
            selector: '[data-testid="buy"]',
            next: 'show-hud',
          },
          'show-hud': {
            action: 'app.hud',
            intent: 'Explain that the purchase path is ready for review.',
            text: 'Buying',
            next: 'done',
          },
          done: { action: 'end', status: 'pass' },
        },
        { description: 'Exercises official ui/app adapters through a project transport.' },
      ),
      title: 'UI adapter smoke',
    };
    const runner = createRecipeRunner({
      actionManifest: manifest,
      adapters: [
        ...createStandardUiAdapters({ transport, actions: Object.keys(manifest.actions) }),
        ...createStandardCoreAdapters({ actions: ['end'] }),
      ],
    });

    const result = await runner.run({
      recipeDocument: recipe,
      artifactsDir: path.join(tempRoot, 'artifacts'),
      projectRoot: tempRoot,
    });
    assert.equal(result.status, 'pass');
    assert.deepEqual(calls, [
      'press-buy:app.hud',
      'press-buy:ui.press',
      'press-buy:app.hud',
      'show-hud:app.hud',
      'recipe-complete:app.hud',
    ]);
    assert.equal(hudPayloads[0]?.text, 'Open the purchase path for the selected asset.');
    assert.notEqual(hudPayloads[0]?.text, 'Artifact note that must not become HUD text');
    const trace = await readJsonFile(result.tracePath);
    assert.equal((trace as Array<{ output?: { action?: string } }>)[0]?.output?.action, 'ui.press');
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('maps React Native bridge transport commands without project-specific ui reimplementation', async () => {
  const tempRoot = await createTempRoot();
  try {
    const manifest: RecipeActionManifestDocument = {
      ...testManifest(['ui.scroll', 'app.hud', 'end']),
      observers: [
        {
          ref: 'ui.screen',
          default_for: ['ui.scroll'],
        },
        {
          ref: 'ui.visible',
          default_for: ['ui.scroll'],
        },
      ],
    };
    const commands: ReactNativeBridgeCommand[] = [];
    const transport = createReactNativeBridgeUiTransport({
      bridge: {
        async send(command) {
          commands.push(command);
          return { command: command.command, payload: command.payload };
        },
      },
    });
    const recipe = {
      ...recipeDocument(
        {
          'scroll-list': {
            action: 'ui.scroll',
            intent: 'Make the target asset rows visible for review.',
            detail: 'Using the React Native bridge scroll primitive',
            test_id: 'AssetList',
            delta_y: 800,
            next: 'hud',
          },
          hud: {
            action: 'app.hud',
            intent: 'Explain that the target asset rows are ready for review.',
            text: 'Scrolled assets',
            next: 'done',
          },
          done: { action: 'end', status: 'pass' },
        },
        { description: 'Exercises official ui/app actions through the RN bridge contract.' },
      ),
      title: 'React Native bridge smoke',
    };
    const runner = createRecipeRunner({
      actionManifest: manifest,
      adapters: [
        ...createStandardUiAdapters({ transport, actions: Object.keys(manifest.actions) }),
        ...createStandardCoreAdapters({ actions: ['end'] }),
      ],
    });

    const result = await runner.run({
      recipeDocument: recipe,
      artifactsDir: path.join(tempRoot, 'artifacts'),
      projectRoot: tempRoot,
    });
    await assert.rejects(
      () => transport.execute('ui.pan', {}, {} as never),
      /ui\.pan is not supported by the React Native bridge\. Next: use the native Agent Device adapter for ui\.pan\./u,
    );

    assert.equal(result.status, 'pass');
    assert.deepEqual(
      commands.map((command) => command.command),
      ['hud', 'scroll', 'observeUi', 'hud', 'hud', 'hud'],
    );
    assert.equal(commands[1]?.payload.test_id, 'AssetList');
    assert.deepEqual(commands[2]?.payload.refs, ['ui.screen', 'ui.visible']);
    assert.equal(commands[3]?.payload.text, 'Make the target asset rows visible for review.');
    assert.equal(commands[3]?.payload.detail, 'Using the React Native bridge scroll primitive');
    assert.equal(commands[4]?.payload.text, 'Scrolled assets');
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('maps CDP scroll into-view recipes to scrollIntoView semantics', async () => {
  const calls: Array<Record<string, unknown>> = [];
  let settleCalls = 0;
  const transport = createCdpWebUiTransport({
    async withPage(_input, callback) {
      const page = {
        async scroll(options: Record<string, unknown>) {
          calls.push(options);
          return { scrolled: true };
        },
        async waitForDomSettled() {
          settleCalls += 1;
        },
      };
      return callback(page as never);
    },
  });

  const result = await transport.execute(
    'ui.scroll',
    {
      test_id: 'target-row',
      scroll_into_view: true,
    },
    {
      nodeId: 'scroll-banner',
      recipe: {},
      projectRoot: '/tmp/project',
      artifactsDir: '/tmp/artifacts',
      env: {},
      outputs: new Map(),
      getOutput: () => undefined,
      resolveProjectPath: (relativePath) => relativePath,
      resolveArtifactPath: (relativePath) => relativePath,
      registerArtifact() {},
      logger: console,
    },
  );

  assert.deepEqual(result, { scrolled: true });
  assert.equal(settleCalls, 1);
  assert.deepEqual(calls, [
    {
      selector: '[data-testid="target-row"], [data-test-id="target-row"], [data-test="target-row"]',
      intoView: true,
      offsetX: undefined,
      offsetY: undefined,
      deltaX: undefined,
      deltaY: undefined,
    },
  ]);
});

test('CDP gestures resolve targets before streaming mouse and touch phases', async () => {
  const makeContext = () =>
    ({
      nodeId: 'gesture',
      recipe: {},
      projectRoot: '/tmp/project',
      artifactsDir: '/tmp/artifacts',
      env: {},
      outputs: new Map(),
      getOutput: () => undefined,
      resolveProjectPath: (relativePath: string) => relativePath,
      resolveArtifactPath: (relativePath: string) => relativePath,
      registerArtifact() {},
      logger: console,
    }) as never;

  for (const pointer of ['mouse', 'touch'] as const) {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const transport = createCdpWebUiTransport({
      async withPage(_input, callback) {
        const page = {
          session: {
            async call(method: string, params: Record<string, unknown>) {
              calls.push({ method, params });
              return {};
            },
          },
          async resolveGesturePoint(target: unknown) {
            assert.equal(target, 'gesture-slider');
            return { x: 40, y: 80 };
          },
          async evaluate() {
            return pointer === 'touch' ? 1 : 0;
          },
          async waitForDomSettled() {},
        };
        return callback(page as never);
      },
    });

    const result = (await transport.execute(
      'ui.drag',
      {
        target: 'gesture-slider',
        path: [
          { x: 20, y: 0 },
          { x: 60, y: 10 },
        ],
        duration_ms: 2,
      },
      makeContext(),
    )) as {
      output: Record<string, unknown>;
      phases: Array<{ phase: string; x: number; y: number }>;
    };

    assert.deepEqual(result.output.resolvedStart, { x: 40, y: 80 });
    assert.deepEqual(result.output.resolvedEnd, { x: 100, y: 90 });
    assert.deepEqual(
      result.phases.map(({ phase, x, y }) => ({ phase, x, y })),
      [
        { phase: 'start', x: 40, y: 80 },
        { phase: 'move', x: 60, y: 80 },
        { phase: 'move', x: 100, y: 90 },
        { phase: 'end', x: 100, y: 90 },
      ],
    );
    assert.deepEqual(
      calls.map(({ method, params }) => [method, params.type]),
      pointer === 'touch'
        ? [
            ['Input.dispatchTouchEvent', 'touchStart'],
            ['Input.dispatchTouchEvent', 'touchMove'],
            ['Input.dispatchTouchEvent', 'touchMove'],
            ['Input.dispatchTouchEvent', 'touchEnd'],
          ]
        : [
            ['Input.dispatchMouseEvent', 'mouseMoved'],
            ['Input.dispatchMouseEvent', 'mousePressed'],
            ['Input.dispatchMouseEvent', 'mouseMoved'],
            ['Input.dispatchMouseEvent', 'mouseMoved'],
            ['Input.dispatchMouseEvent', 'mouseReleased'],
          ],
    );
  }
});

test('adapter-specific gestures fail preflight with the supporting adapter names', async () => {
  const manifest = testManifest(['end', 'ui.pan']);
  manifest.actions['ui.pan']!.adapters = ['android', 'ios'];
  const runner = createRecipeRunner({
    actionManifest: manifest,
    adapters: [
      defineActionHandler({
        action: 'ui.pan',
        async execute() {
          return { output: { ok: true } };
        },
      }),
    ],
  });

  await assert.rejects(
    () =>
      runner.preflight({
        recipeDocument: recipeDocument({
          gesture: {
            action: 'ui.pan',
            intent: 'Move the requested surface to a new state.',
            target: 'gesture-surface',
            delta: { x: 30, y: 0 },
            duration_ms: 300,
            next: 'done',
          },
          done: { action: 'end', status: 'pass' },
        }),
        adapter: 'web',
        projectRoot: '/tmp/project',
        artifactsDir: '/tmp/artifacts',
      }),
    new RegExp(
      'recipe\\.action_not_supported_by_adapter workflow\\.nodes\\.gesture\\.action: ' +
        'Adapter web does not support recipe action ui\\.pan\\. Supporting adapters: android, ios\\. ' +
        'Next: farmslot recipe run --adapter android <recipe>',
      'u',
    ),
  );
});

test('gesture phase records survive adapter normalization into the retained trace', async () => {
  const tempRoot = await createTempRoot();
  const manifest = testManifest(['end']);
  manifest.actions['ui.drag'] = testAction('ui.drag', {
    schema: {
      type: 'object',
      properties: {
        target: { type: 'string' },
        delta: {
          type: 'object',
          properties: { x: { type: 'number' }, y: { type: 'number' } },
          required: ['x', 'y'],
          additionalProperties: false,
        },
        duration_ms: { type: 'integer', minimum: 1 },
      },
      required: ['target', 'delta', 'duration_ms'],
      additionalProperties: false,
    },
    examples: [
      {
        action: 'ui.drag',
        intent: 'Move the requested control to a new value.',
        target: 'slider',
        delta: { x: 40, y: 0 },
        duration_ms: 300,
        next: 'done',
      },
    ],
  });
  const transport: UiActionTransport = {
    async execute() {
      return {
        kind: 'ui-transport-result',
        output: {
          resolvedStart: { x: 20, y: 30 },
          resolvedEnd: { x: 60, y: 30 },
        },
        phases: [
          { phase: 'start', x: 20, y: 30, elapsedMs: 0 },
          { phase: 'move', x: 60, y: 30, elapsedMs: 280 },
          { phase: 'end', x: 60, y: 30, elapsedMs: 300 },
        ],
        settlementWarning: 'CDP document did not settle within 100ms',
      };
    },
  };

  try {
    const runner = createRecipeRunner({
      actionManifest: manifest,
      adapters: [
        ...createStandardUiAdapters({ transport, actions: ['ui.drag'] }),
        ...createStandardCoreAdapters({ actions: ['end'] }),
      ],
    });
    const result = await runner.run({
      recipeDocument: recipeDocument({
        drag: {
          action: 'ui.drag',
          intent: 'Move the requested control to a new value.',
          target: 'slider',
          delta: { x: 40, y: 0 },
          duration_ms: 300,
          next: 'done',
        },
        done: { action: 'end', status: 'pass' },
      }),
      projectRoot: tempRoot,
      artifactsDir: path.join(tempRoot, 'artifacts'),
    });
    const trace = JSON.parse(await readFile(result.tracePath, 'utf8')) as Array<{
      nodeId: string;
      phases?: unknown;
      output?: unknown;
    }>;
    assert.deepEqual(trace.find(({ nodeId }) => nodeId === 'drag')?.phases, [
      { phase: 'start', x: 20, y: 30, elapsedMs: 0 },
      { phase: 'move', x: 60, y: 30, elapsedMs: 280 },
      { phase: 'end', x: 60, y: 30, elapsedMs: 300 },
    ]);
    assert.deepEqual(trace.find(({ nodeId }) => nodeId === 'drag')?.output, {
      resolvedStart: { x: 20, y: 30 },
      resolvedEnd: { x: 60, y: 30 },
      settlementWarning: 'CDP document did not settle within 100ms',
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('CDP page scroll uses the document root when window globals are unavailable', async () => {
  const scrolls: Array<[number, number]> = [];
  const page = new CdpWebPage({
    async call(method: string, params: Record<string, unknown> = {}) {
      assert.equal(method, 'Runtime.evaluate');
      const context = vm.createContext({
        document: {
          scrollingElement: {
            scrollLeft: 0,
            scrollTop: 0,
            scrollBy(options: { left: number; top: number }) {
              scrolls.push(['by', options.left, options.top]);
              this.scrollLeft += options.left;
              this.scrollTop += options.top;
            },
            scrollTo(options: { left: number; top: number }) {
              scrolls.push(['to', options.left, options.top]);
              this.scrollLeft = options.left;
              this.scrollTop = options.top;
            },
          },
          documentElement: null,
        },
      });
      // Round-trip like CDP returnByValue so vm-realm objects compare structurally.
      return {
        result: {
          value: JSON.parse(JSON.stringify(vm.runInContext(String(params.expression), context))),
        },
      };
    },
  } as never);

  const relative = (await page.scroll({ deltaX: 4, deltaY: 120 })) as Record<string, unknown>;
  assert.deepEqual(relative, {
    scrolled: true,
    mode: 'relative',
    before: { x: 0, y: 0 },
    after: { x: 4, y: 120 },
  });
  const absolute = (await page.scroll({ offsetY: 40 })) as Record<string, unknown>;
  assert.equal(absolute.mode, 'absolute');
  assert.deepEqual(scrolls, [
    ['by', 4, 120],
    ['to', 0, 40],
  ]);
});

test('CDP full-surface screenshots use reported page dimensions and fail without them', async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const page = new CdpWebPage({
    async call(method: string, params: Record<string, unknown> = {}) {
      calls.push({ method, params });
      if (method === 'Page.getLayoutMetrics') {
        return { cssContentSize: { width: 1280, height: 3200 } };
      }
      if (method === 'Page.captureScreenshot') return { data: 'cG5n' };
      return {};
    },
  } as never);

  assert.equal(await page.screenshot(undefined, undefined, { fullPage: true }), 'cG5n');
  assert.deepEqual(calls, [
    { method: 'Page.getLayoutMetrics', params: {} },
    {
      method: 'Page.captureScreenshot',
      params: {
        format: 'png',
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: 1280, height: 3200, scale: 1 },
      },
    },
  ]);

  const missingMetricsPage = new CdpWebPage({
    async call() {
      return {};
    },
  } as never);
  await assert.rejects(
    () => missingMetricsPage.screenshot(undefined, undefined, { fullPage: true }),
    /did not report the full page dimensions/u,
  );
});

test('maps typed numeric recipe parameters to CDP input text', async () => {
  const values: string[] = [];
  const transport = createCdpWebUiTransport({
    async withPage(_input, callback) {
      const page = {
        async setInput(_selector: string, value: string) {
          values.push(value);
          return { value };
        },
        async waitForDomSettled() {},
      };
      return callback(page as never);
    },
  });

  await transport.execute(
    'ui.set_input',
    { selector: '[data-testid="limit-price-input"] input', value: 2000 },
    {
      nodeId: 'set-limit-price',
      recipe: {},
      projectRoot: '/tmp/project',
      artifactsDir: '/tmp/artifacts',
      env: {},
      outputs: new Map(),
      getOutput: () => undefined,
      resolveProjectPath: (relativePath) => relativePath,
      resolveArtifactPath: (relativePath) => relativePath,
      registerArtifact() {},
      logger: console,
    },
  );

  assert.deepEqual(values, ['2000']);
});

test('CDP observations and selectors traverse open shadow roots', async () => {
  const expressions: string[] = [];
  const page = new CdpWebPage({
    async call(method: string, params: Record<string, unknown>) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
      if (method === 'Runtime.evaluate') {
        expressions.push(String(params.expression));
        return {
          result: {
            value: {
              x: 10,
              y: 20,
              selector: '[data-test-id="inside-shadow"]',
              tagName: 'BUTTON',
            },
          },
        };
      }
      return {};
    },
  } as never);

  await page.click('[data-test-id="inside-shadow"]');
  await page.observe(['ui.visible']);

  assert.match(expressions[0] ?? '', /querySelectorDeep/u);
  assert.match(expressions[0] ?? '', /shadowRoot/u);
  const observationExpression = expressions.at(-1) ?? '';
  assert.match(observationExpression, /querySelectorAllDeep/u);
  assert.match(observationExpression, /shadowRoot/u);
  assert.match(observationExpression, /testAttribute/u);
  assert.match(observationExpression, /'data-test-id'/u);
  assert.match(observationExpression, /shadowHostFor/u);
  assert.doesNotMatch(observationExpression, /ShadowRoot/u);
  assert.doesNotMatch(observationExpression, /getAttribute\('value'\)/u);
});

test('CDP public isolated-world evaluation recovers on its first call after navigation', async () => {
  const calls: {
    method: string;
    params: Record<string, unknown>;
  }[] = [];
  let frame = 1;
  let staleEvaluationPending = false;
  const page = new CdpWebPage({
    async call(method: string, params: Record<string, unknown> = {}) {
      calls.push({ method, params });
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: `main-frame-${frame}` } } };
      }
      if (method === 'Page.createIsolatedWorld') {
        return { executionContextId: 16 + frame };
      }
      if (staleEvaluationPending) {
        staleEvaluationPending = false;
        throw new Error('Execution context was destroyed.');
      }
      return { result: { value: { frame } } };
    },
  } as never);

  const first = await page.evaluateInIsolatedWorld<{ frame: number }>(
    'globalThis.ready',
    'consumer-world',
  );
  frame = 2;
  staleEvaluationPending = true;
  const afterNavigation = await page.evaluateInIsolatedWorld<{ frame: number }>(
    'globalThis.ready',
    'consumer-world',
  );

  assert.deepEqual(first, { frame: 1 });
  assert.deepEqual(afterNavigation, { frame: 2 });
  assert.deepEqual(calls, [
    { method: 'Page.getFrameTree', params: {} },
    {
      method: 'Page.createIsolatedWorld',
      params: { frameId: 'main-frame-1', worldName: 'consumer-world' },
    },
    {
      method: 'Runtime.evaluate',
      params: {
        expression: 'globalThis.ready',
        contextId: 17,
        awaitPromise: true,
        returnByValue: true,
      },
    },
    {
      method: 'Runtime.evaluate',
      params: {
        expression: 'globalThis.ready',
        contextId: 17,
        awaitPromise: true,
        returnByValue: true,
      },
    },
    { method: 'Page.getFrameTree', params: {} },
    {
      method: 'Page.createIsolatedWorld',
      params: { frameId: 'main-frame-2', worldName: 'consumer-world' },
    },
    {
      method: 'Runtime.evaluate',
      params: {
        expression: 'globalThis.ready',
        contextId: 18,
        awaitPromise: true,
        returnByValue: true,
      },
    },
  ]);
});

test('CDP public isolated-world evaluation does not retry page-authored exceptions', async () => {
  let evaluationCount = 0;
  const page = new CdpWebPage({
    async call(method: string) {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main-frame' } } };
      }
      if (method === 'Page.createIsolatedWorld') {
        return { executionContextId: 17 };
      }
      evaluationCount += 1;
      return {
        exceptionDetails: {
          exception: { description: 'Execution context was destroyed.' },
        },
      };
    },
  } as never);

  await assert.rejects(
    page.evaluateInIsolatedWorld('throw new Error("Execution context was destroyed.")', 'consumer'),
    /Execution context was destroyed\./u,
  );
  assert.equal(evaluationCount, 1);
});

test('CDP navigation waits for the loaded document before returning', async () => {
  let loadHandler: (() => void) | undefined;
  let ready = false;
  const calls: string[] = [];
  const page = new CdpWebPage({
    on(method: string, handler: () => void) {
      assert.equal(method, 'Page.loadEventFired');
      loadHandler = handler;
      return () => {
        loadHandler = undefined;
      };
    },
    async call(method: string, _params: Record<string, unknown>) {
      calls.push(method);
      if (method === 'Page.getNavigationHistory') {
        return {
          currentIndex: 0,
          entries: [{ url: 'https://example.test/current' }],
        };
      }
      if (method === 'Runtime.evaluate') {
        return {
          result: {
            value: { ready, url: 'https://example.test/next' },
          },
        };
      }
      if (method === 'Page.navigate') {
        setTimeout(() => {
          ready = true;
          loadHandler?.();
        }, 20);
        return { loaderId: 'new-document' };
      }
      return {};
    },
  } as never);

  await page.navigate('https://example.test/next', 1_000);

  assert.deepEqual(calls, ['Page.getNavigationHistory', 'Page.navigate', 'Runtime.evaluate']);
  assert.equal(loadHandler, undefined);
});

test('CDP navigation never resolves URLs in a scuttled page realm', async () => {
  let loadHandler: (() => void) | undefined;
  const page = new CdpWebPage({
    on(method: string, handler: () => void) {
      assert.equal(method, 'Page.loadEventFired');
      loadHandler = handler;
      return () => {
        loadHandler = undefined;
      };
    },
    async call(method: string, params: Record<string, unknown>) {
      if (method === 'Page.getNavigationHistory') {
        return {
          currentIndex: 0,
          entries: [{ url: 'chrome-extension://example/home.html#/' }],
        };
      }
      if (method === 'Page.navigate') {
        assert.deepEqual(params, { url: 'https://example.test/perps' });
        setTimeout(() => loadHandler?.(), 0);
        return { loaderId: 'new-document' };
      }
      const expression = String(params.expression);
      assert.doesNotMatch(expression, /new URL/u);
      return {
        result: {
          value: { ready: true, url: 'https://example.test/perps' },
        },
      };
    },
  } as never);

  await page.navigate('https://example.test/perps', 1_000);
});

test('CDP navigation resolves relative URLs against the browser-reported Extension URL', async () => {
  let loadHandler: (() => void) | undefined;
  const page = new CdpWebPage({
    on(_method: string, handler: () => void) {
      loadHandler = handler;
      return () => {
        loadHandler = undefined;
      };
    },
    async call(method: string, params: Record<string, unknown>) {
      if (method === 'Page.getNavigationHistory') {
        return {
          currentIndex: 0,
          entries: [{ url: 'chrome-extension://example/home.html#/old' }],
        };
      }
      if (method === 'Page.navigate') {
        assert.deepEqual(params, { url: 'chrome-extension://example/home.html#/perps' });
        return {};
      }
      loadHandler?.();
      return {
        result: {
          value: { ready: true, url: 'chrome-extension://example/home.html#/perps' },
        },
      };
    },
  } as never);

  await page.navigate('#/perps', 1_000);
});

test('CDP navigation accepts an intercepted external URL only after the page changes', async () => {
  let currentUrl = 'chrome-extension://example/home.html#/';
  const page = new CdpWebPage({
    on() {
      return () => {};
    },
    async call(method: string) {
      if (method === 'Page.getNavigationHistory') {
        return { currentIndex: 0, entries: [{ url: currentUrl }] };
      }
      if (method === 'Page.navigate') {
        currentUrl = 'chrome-extension://example/home.html#link?u=%2Fperps';
        return { errorText: 'net::ERR_ABORTED', loaderId: 'intercepted-document' };
      }
      return { result: { value: { ready: true, url: currentUrl } } };
    },
  } as never);

  await page.navigate('https://link.example/perps', 1_000);
});

test('CDP navigation waits for a delayed intercepted URL change', async () => {
  const originalUrl = 'chrome-extension://example/home.html#/';
  let historyReads = 0;
  const page = new CdpWebPage({
    on() {
      return () => {};
    },
    async call(method: string) {
      if (method === 'Page.getNavigationHistory') {
        historyReads += 1;
        return {
          currentIndex: 0,
          entries: [
            {
              url:
                historyReads < 3
                  ? originalUrl
                  : 'chrome-extension://example/home.html#link?u=%2Fperps',
            },
          ],
        };
      }
      if (method === 'Page.navigate') return { errorText: 'net::ERR_ABORTED' };
      return {
        result: {
          value: { ready: true, url: 'chrome-extension://example/home.html#link?u=%2Fperps' },
        },
      };
    },
  } as never);

  await page.navigate('https://link.example/perps', 1_000);
  assert.equal(historyReads, 3);
});

test('CDP navigation rejects an aborted URL when the page does not change', async () => {
  const currentUrl = 'chrome-extension://example/home.html#/';
  const page = new CdpWebPage({
    on() {
      return () => {};
    },
    async call(method: string) {
      if (method === 'Page.getNavigationHistory') {
        return { currentIndex: 0, entries: [{ url: currentUrl }] };
      }
      if (method === 'Page.navigate') return { errorText: 'net::ERR_ABORTED' };
      return { result: { value: { ready: true, url: currentUrl } } };
    },
  } as never);

  await assert.rejects(
    page.navigate('https://link.example/perps', 1_000),
    /CDP navigation failed: net::ERR_ABORTED/u,
  );
});

test('CDP same-document navigation waits for the requested location', async () => {
  let pollCount = 0;
  const page = new CdpWebPage({
    on() {
      return () => {};
    },
    async call(method: string, _params: Record<string, unknown>) {
      if (method === 'Page.getNavigationHistory') {
        return {
          currentIndex: 0,
          entries: [{ url: 'https://example.test/#old' }],
        };
      }
      if (method === 'Page.navigate') return {};
      pollCount += 1;
      return {
        result: {
          value: {
            ready: true,
            url: pollCount > 1 ? 'https://example.test/#ready' : 'https://example.test/#old',
          },
        },
      };
    },
  } as never);

  await page.navigate('#ready', 1_000);

  assert.equal(pollCount, 2);
});

test('CDP navigation defers DOM settlement to the shared settle wrapper', async () => {
  const expressions: string[] = [];
  const isolatedWorldCalls: Record<string, unknown>[] = [];
  const evaluationCalls: Record<string, unknown>[] = [];
  const page = new CdpWebPage({
    on() {
      return () => {};
    },
    async call(method: string, params: Record<string, unknown>) {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main' } } };
      }
      if (method === 'Page.createIsolatedWorld') {
        isolatedWorldCalls.push(params);
        return { executionContextId: 7 };
      }
      if (method === 'Page.getNavigationHistory') {
        return {
          currentIndex: 0,
          entries: [{ url: 'https://example.test/#old' }],
        };
      }
      if (method === 'Page.navigate') return {};
      evaluationCalls.push(params);
      const expression = String(params.expression);
      expressions.push(expression);
      if (expression.startsWith('new Promise(')) return { result: { value: true } };
      return {
        result: { value: { ready: true, url: 'https://example.test/#ready' } },
      };
    },
  } as never);

  await page.navigate('#ready', 1_000);

  assert.equal(
    expressions.find((expression) => expression.startsWith('new Promise(')),
    undefined,
  );

  await page.waitForDomSettled(100);
  const settleExpression = expressions.find((expression) => expression.startsWith('new Promise('));
  assert.match(settleExpression ?? '', /MutationObserver/u);
  assert.match(settleExpression ?? '', /requestAnimationFrame/u);
  assert.match(settleExpression ?? '', /element\.shadowRoot/u);
  assert.match(settleExpression ?? '', /setInterval\(discoverRoots/u);
  assert.match(settleExpression ?? '', /document\.getAnimations/u);
  assert.match(settleExpression ?? '', /animation\.playState === 'running'/u);
  assert.match(
    settleExpression ?? '',
    /reject\(new Error\('DOM remained active for this settlement attempt\.'/u,
  );
  assert.match(settleExpression ?? '', /globalThis\[key\] = cancel/u);
  assert.match(settleExpression ?? '', /resolve\(false\)/u);
  assert.deepEqual(isolatedWorldCalls, [{ frameId: 'main', worldName: 'farmslot-dom-settlement' }]);
  assert.equal(
    evaluationCalls.find((call) => String(call.expression).startsWith('new Promise('))?.contextId,
    7,
  );
});

test('CDP settlement cancellation resolves the older in-page probe', async () => {
  let evaluationCount = 0;
  let notifyFirstEvaluation!: () => void;
  const firstEvaluation = new Promise<void>((resolve) => {
    notifyFirstEvaluation = resolve;
  });
  const values: unknown[] = [];
  const sandbox = {
    clearInterval,
    clearTimeout,
    document: {
      getAnimations: () => [],
      querySelectorAll: () => [],
    },
    MutationObserver: class {
      disconnect() {}
      observe() {}
    },
    requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
    setInterval,
    setTimeout,
  };
  const page = new CdpWebPage({
    async call(method: string, params: Record<string, unknown> = {}) {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main' } } };
      }
      if (method === 'Page.createIsolatedWorld') {
        return { executionContextId: 7 };
      }
      assert.equal(method, 'Runtime.evaluate');
      evaluationCount += 1;
      const valuePromise = vm.runInNewContext(
        String(params.expression),
        sandbox,
      ) as Promise<unknown>;
      if (evaluationCount === 1) notifyFirstEvaluation();
      const value = await valuePromise;
      values.push(value);
      return { result: { value } };
    },
  } as never);

  const first = page.waitForDomSettled(100);
  await firstEvaluation;
  const second = page.waitForDomSettled(100);
  const [firstResult, secondResult] = await Promise.allSettled([first, second]);

  assert.equal(firstResult.status, 'rejected');
  assert.match(
    String(firstResult.status === 'rejected' ? firstResult.reason : ''),
    /settlement was superseded by another probe/u,
  );
  assert.equal(secondResult.status, 'fulfilled');
  assert.deepEqual(values, [false, true]);
});

test('CDP settlement does not retry non-transient evaluation failures', async () => {
  let evaluationCount = 0;
  const page = new CdpWebPage({
    async call(method: string) {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main' } } };
      }
      if (method === 'Page.createIsolatedWorld') {
        return { executionContextId: 7 };
      }
      evaluationCount += 1;
      throw new Error('CDP websocket closed.');
    },
  } as never);

  await assert.rejects(page.waitForDomSettled(100), /within 100ms: CDP websocket closed/u);
  assert.equal(evaluationCount, 1);
});

test('CDP settlement does not retry without enough time for a quiet window', async () => {
  let createWorldCalls = 0;
  const page = new CdpWebPage({
    async call(method: string) {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main' } } };
      }
      if (method === 'Page.createIsolatedWorld') {
        createWorldCalls += 1;
        return { executionContextId: createWorldCalls };
      }
      await new Promise((resolve) => setTimeout(resolve, 75));
      throw new Error('Execution context was destroyed.');
    },
  } as never);

  await assert.rejects(
    page.waitForDomSettled(100),
    /within 100ms: Execution context was destroyed/u,
  );
  assert.equal(createWorldCalls, 1);
});

for (const transientError of [
  'Execution context was destroyed.',
  'Execution context with given id not found',
  'Cannot find context with specified id',
  'Execution context is not available in detached frame',
  'Inspected target navigated or closed',
  'Not attached to an active page',
  'Session with given id not found',
]) {
  test(`CDP settlement recreates its isolated world after: ${transientError}`, async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    let contextId = 0;
    const page = new CdpWebPage({
      async call(method: string, params: Record<string, unknown> = {}) {
        calls.push({ method, params });
        if (method === 'Page.getFrameTree') {
          // Chromium keeps the main frame id stable across ordinary navigations.
          return { frameTree: { frame: { id: 'main' } } };
        }
        if (method === 'Page.createIsolatedWorld') {
          contextId += 1;
          return { executionContextId: contextId };
        }
        assert.equal(method, 'Runtime.evaluate');
        if (contextId === 1) throw new Error(transientError);
        return { result: { value: true } };
      },
    } as never);

    await page.waitForDomSettled(200);

    assert.deepEqual(
      calls
        .filter(({ method }) => method === 'Page.createIsolatedWorld')
        .map(({ params }) => params),
      [
        { frameId: 'main', worldName: 'farmslot-dom-settlement' },
        { frameId: 'main', worldName: 'farmslot-dom-settlement' },
      ],
    );
    assert.deepEqual(
      calls
        .filter(({ method }) => method === 'Runtime.evaluate')
        .map(({ params }) => params.contextId),
      [1, 2],
    );
  });
}

test('CDP settlement retries when isolated-world creation races a stale frame', async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let createAttempt = 0;
  const page = new CdpWebPage({
    async call(method: string, params: Record<string, unknown> = {}) {
      calls.push({ method, params });
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main' } } };
      }
      if (method === 'Page.createIsolatedWorld') {
        createAttempt += 1;
        if (createAttempt === 1) throw new Error('No frame for given id found');
        return { executionContextId: createAttempt };
      }
      assert.equal(method, 'Runtime.evaluate');
      return { result: { value: true } };
    },
  } as never);

  await page.waitForDomSettled(200);

  assert.deepEqual(
    calls.filter(({ method }) => method === 'Page.createIsolatedWorld').map(({ params }) => params),
    [
      { frameId: 'main', worldName: 'farmslot-dom-settlement' },
      { frameId: 'main', worldName: 'farmslot-dom-settlement' },
    ],
  );
});

test('CDP settlement reuses an isolated world while the main frame is unchanged', async () => {
  let createWorldCalls = 0;
  const page = new CdpWebPage({
    async call(method: string) {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main' } } };
      }
      if (method === 'Page.createIsolatedWorld') {
        createWorldCalls += 1;
        return { executionContextId: 7 };
      }
      assert.equal(method, 'Runtime.evaluate');
      return { result: { value: true } };
    },
  } as never);

  await page.waitForDomSettled(100);
  await page.waitForDomSettled(100);

  assert.equal(createWorldCalls, 1);
});

test('CDP ui.navigate honors the settle contract through the shared wrapper', async () => {
  const makeContext = () =>
    ({
      nodeId: 'navigate-node',
      recipe: {},
      projectRoot: '/tmp/project',
      artifactsDir: '/tmp/artifacts',
      env: {},
      outputs: new Map(),
      getOutput: () => undefined,
      resolveProjectPath: (relativePath: string) => relativePath,
      resolveArtifactPath: (relativePath: string) => relativePath,
      registerArtifact() {},
      logger: console,
    }) as never;
  let settleCalls = 0;
  const transport = createCdpWebUiTransport({
    async withPage(_input, callback) {
      const page = {
        async navigate() {
          return { loaderId: 'doc' };
        },
        async waitForDomSettled() {
          settleCalls += 1;
          throw new Error('CDP document did not settle within 100ms');
        },
      };
      return callback(page as never);
    },
  });

  const skipped = await transport.execute(
    'ui.navigate',
    { target: '#live', settle: false },
    makeContext(),
  );
  assert.deepEqual(skipped, { loaderId: 'doc' });
  assert.equal(settleCalls, 0);

  const warned = await transport.execute('ui.navigate', { target: '#next' }, makeContext());
  assert.deepEqual(warned, {
    loaderId: 'doc',
    settlementWarning: 'CDP document did not settle within 100ms',
  });
  assert.equal(settleCalls, 1);
});

test('CDP settlement ignores infinite animations while waiting for quiet DOM', async () => {
  const expressions: string[] = [];
  const page = new CdpWebPage({
    async call(method: string, params: Record<string, unknown>) {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main' } } };
      }
      if (method === 'Page.createIsolatedWorld') {
        return { executionContextId: 7 };
      }
      assert.equal(method, 'Runtime.evaluate');
      expressions.push(String(params.expression));
      return { result: { value: true } };
    },
  } as never);

  await page.waitForDomSettled(100);

  const settleExpression = expressions[0] ?? '';
  assert.match(settleExpression, /getTiming\(\)\.iterations !== Infinity/u);
  assert.match(settleExpression, /finiteAnimations\.some/u);
  assert.doesNotMatch(settleExpression, /animations\.some\(/u);
});

test('CDP settlement failure preserves the successful action result with a warning', async () => {
  const transport = createCdpWebUiTransport({
    async withPage(_input, callback) {
      const page = {
        async clickText() {
          return { clicked: true, text: 'Ready Workspace' };
        },
        async waitForDomSettled() {
          throw new Error('CDP document did not settle within 100ms');
        },
      };
      return callback(page as never);
    },
  });

  const result = await transport.execute(
    'ui.press',
    { text: 'Ready Workspace', timeout_ms: 100 },
    {
      nodeId: 'open-ready',
      recipe: {},
      projectRoot: '/tmp/project',
      artifactsDir: '/tmp/artifacts',
      env: {},
      outputs: new Map(),
      getOutput: () => undefined,
      resolveProjectPath: (relativePath) => relativePath,
      resolveArtifactPath: (relativePath) => relativePath,
      registerArtifact() {},
      logger: console,
    },
  );

  assert.deepEqual(result, {
    clicked: true,
    text: 'Ready Workspace',
    settlementWarning: 'CDP document did not settle within 100ms',
  });
});

test('CDP settle false skips DOM settlement entirely', async () => {
  let settleCalls = 0;
  const transport = createCdpWebUiTransport({
    async withPage(_input, callback) {
      const page = {
        async clickText() {
          return { clicked: true };
        },
        async waitForDomSettled() {
          settleCalls += 1;
        },
      };
      return callback(page as never);
    },
  });

  const result = await transport.execute(
    'ui.press',
    { text: 'Live status', settle: false },
    {
      nodeId: 'open-live',
      recipe: {},
      projectRoot: '/tmp/project',
      artifactsDir: '/tmp/artifacts',
      env: {},
      outputs: new Map(),
      getOutput: () => undefined,
      resolveProjectPath: (relativePath) => relativePath,
      resolveArtifactPath: (relativePath) => relativePath,
      registerArtifact() {},
      logger: console,
    },
  );

  assert.deepEqual(result, { clicked: true });
  assert.equal(settleCalls, 0);
});

test('CDP click hit-testing crosses shadow boundaries with composed ancestry', async () => {
  const expressions: string[] = [];
  const page = new CdpWebPage({
    async call(method: string, params: Record<string, unknown>) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
      if (method === 'Runtime.evaluate') {
        expressions.push(String(params.expression));
        return { result: { value: { x: 1, y: 2, selector: 's', tagName: 'BUTTON' } } };
      }
      return {};
    },
  } as never);

  await page.click('[data-test-id="inside-shadow"]');

  const clickExpression = expressions[0] ?? '';
  assert.match(clickExpression, /composedContains/u);
  assert.match(clickExpression, /shadowHostFor\(root\)/u);
  assert.doesNotMatch(clickExpression, /ShadowRoot/u);
  assert.doesNotMatch(clickExpression, /element\.contains\(hit\)/u);
});

test('CDP deep text matching uses rendered text without scanning textContent', async () => {
  const expressions: string[] = [];
  const page = new CdpWebPage({
    async call(method: string, params: Record<string, unknown>) {
      assert.equal(method, 'Runtime.evaluate');
      expressions.push(String(params.expression));
      return { result: { value: true } };
    },
  } as never);

  await page.waitFor({ text: 'Review Workspace', timeoutMs: 100 });

  assert.match(expressions[0] ?? '', /renderedTextDeep/u);
  assert.match(expressions[0] ?? '', /createTreeWalker\(root, 4\)/u);
  assert.doesNotMatch(expressions[0] ?? '', /NodeFilter/u);
  assert.match(expressions[0] ?? '', /isRenderedDeep\(node\.parentElement\)/u);
  assert.doesNotMatch(expressions[0] ?? '', /textContent/u);
});

test('CDP visible observations omit labels for non-rendered targets', async () => {
  const expressions: string[] = [];
  const page = new CdpWebPage({
    async call(_method: string, params: Record<string, unknown>) {
      expressions.push(String(params.expression));
      return { result: { value: { items: [], hidden_or_offscreen: [] } } };
    },
  } as never);

  await page.observe(['ui.visible']);

  const expression = expressions[0] ?? '';
  assert.match(expression, /label: includeLabel \? textFor\(el\) : undefined/u);
  assert.match(expression, /itemFor\(el, rendered \? rect : undefined, rendered\)/u);
  assert.match(expression, /shadowHostFor\(root\)/u);
  assert.doesNotMatch(expression, /ShadowRoot/u);
  assert.match(expression, /Number\(style\.opacity \|\| 1\) <= 0/u);
  assert.doesNotMatch(expression, /'\[data-testid\]'/u);
  assert.match(expression, /parts\.join\(' > '\)/u);
  assert.doesNotMatch(expression, /el\.textContent/u);
  assert.doesNotMatch(expression, /CSS\.escape/u);
  assert.doesNotMatch(expression, /Node\.ELEMENT_NODE/u);
});

test('CDP screen observations omit query parameters and sensitive fragments', async () => {
  const expressions: string[] = [];
  const page = new CdpWebPage({
    async call(_method: string, params: Record<string, unknown>) {
      expressions.push(String(params.expression));
      return { result: { value: {} } };
    },
  } as never);

  await page.observe(['ui.screen']);

  const expression = expressions[0] ?? '';
  assert.match(expression, /location\.origin \+ location\.pathname/u);
  assert.match(expression, /const hashPath = location\.hash\.split\('\?'\)\[0\]/u);
  assert.match(expression, /!hashPath\.includes\('='\)/u);
  assert.doesNotMatch(expression, /url: location\.href/u);
});

test('CDP visible waits use viewport visibility and presses validate hit targets', async () => {
  const expressions: string[] = [];
  const page = new CdpWebPage({
    async call(method: string, params: Record<string, unknown>) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
      if (method === 'Runtime.evaluate') {
        expressions.push(String(params.expression));
        if (expressions.length === 1) return { result: { value: true } };
        return { result: { value: { x: 10, y: 20, selector: '#submit', tagName: 'BUTTON' } } };
      }
      return {};
    },
  } as never);

  await page.waitFor({ selector: '#submit', expected: 'visible', timeoutMs: 100 });
  await page.click('#submit');

  assert.match(expressions[0] ?? '', /isVisibleDeep\(el\)/u);
  assert.match(expressions[1] ?? '', /clickablePointDeep\(el, true\)/u);
  assert.match(expressions[1] ?? '', /elementFromPoint/u);
  assert.match(expressions[1] ?? '', /Target is disabled/u);
  assert.match(expressions[1] ?? '', /Target is obscured/u);
});

function box(top: number, bottom: number): typeof RECT {
  return { x: 0, y: top, left: 0, top, right: 100, bottom, width: 100, height: bottom - top };
}

// The Extension order form: a scroll container that ends above a fixed footer holding the
// submit button, as when the docked recipe HUD reserves the bottom of the page.
function fixedFooterPage(
  footerStyle: Record<string, string>,
  containerStyle: Record<string, string> = {},
  buttonStyle: Record<string, string> = {},
  footerRect = box(890, 1000),
) {
  const document = new FakeDocument();
  const container = element(document, 'div');
  container.rect = box(0, 900);
  container.computed = { overflow: 'auto', overflowY: 'auto', ...containerStyle };
  const footer = element(document, 'div');
  footer.rect = footerRect;
  footer.computed = footerStyle;
  const button = element(document, 'button', 'Submit');
  button.id = 'submit';
  button.rect = box(920, 970);
  button.computed = buttonStyle;
  footer.append(button);
  container.append(footer);
  document.body.append(container);
  return fakeDomPage(document).page;
}

test('CDP visible waits ignore overflow ancestors above a fixed element', async () => {
  await fixedFooterPage({ position: 'fixed' }).waitFor({
    selector: '#submit',
    expected: 'visible',
    timeoutMs: 100,
  });
  await assert.rejects(
    fixedFooterPage({ position: 'static' }).waitFor({
      selector: '#submit',
      expected: 'visible',
      timeoutMs: 100,
    }),
    /ui\.wait_for timed out/u,
  );
  for (const containingBlock of [
    { transform: 'translateZ(0)' },
    { translate: '10px 0' },
    { willChange: 'opacity, transform' },
    { willChange: 'backdrop-filter' },
    { containerType: 'inline-size' },
    { containerType: 'size scroll-state' },
    { containerType: 'inline-size scroll-state' },
    { transformStyle: 'preserve-3d' },
    { willChange: 'transform-style' },
  ]) {
    await assert.rejects(
      fixedFooterPage({ position: 'fixed' }, containingBlock).waitFor({
        selector: '#submit',
        expected: 'visible',
        timeoutMs: 100,
      }),
      /ui\.wait_for timed out/u,
    );
  }
  await fixedFooterPage({ position: 'fixed' }, { containerType: 'scroll-state' }).waitFor({
    selector: '#submit',
    expected: 'visible',
    timeoutMs: 100,
  });
  await fixedFooterPage({ position: 'fixed' }, { willChange: 'transform-origin, opacity' }).waitFor(
    {
      selector: '#submit',
      expected: 'visible',
      timeoutMs: 100,
    },
  );
  // The element itself fixed escapes the container; a fixed ancestor with overflow still clips it.
  await fixedFooterPage({}, {}, { position: 'fixed' }).waitFor({
    selector: '#submit',
    expected: 'visible',
    timeoutMs: 100,
  });
  await assert.rejects(
    fixedFooterPage({ position: 'fixed', overflow: 'hidden' }, {}, {}, box(890, 910)).waitFor({
      selector: '#submit',
      expected: 'visible',
      timeoutMs: 100,
    }),
    /ui\.wait_for timed out/u,
  );
});

test('extracts browser extension ids from CDP targets', () => {
  assert.equal(
    extensionIdFromTarget({ url: 'chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn/home.html' }),
    'nkbihfbeogaeaoehlefnkodbefgpgknn',
  );
  assert.equal(extensionIdFromTarget({ url: 'https://example.test' }), undefined);
});

test('preflight rejects empty switch.equals and param defaults resolving to empty switch.value', async () => {
  const tempRoot = await createTempRoot();
  try {
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    });
    const makeSwitchRecipe = (
      switchNode: Record<string, unknown>,
      paramsSchema?: Record<string, unknown>,
    ) =>
      recipeDocument(
        {
          choose: {
            action: 'switch',
            intent: 'Choose the requested preparation branch.',
            cases: { match: 'yes' },
            default: 'no',
            ...switchNode,
          },
          yes: { action: 'end', status: 'pass' },
          no: { action: 'end', status: 'pass' },
        },
        paramsSchema ? { paramsSchema } : undefined,
      );

    await assert.rejects(
      runner.preflight({
        recipeDocument: makeSwitchRecipe({ value: 'ready', equals: '' }),
        artifactsDir: path.join(tempRoot, 'artifacts-empty-equals'),
        projectRoot: tempRoot,
      }),
      /switch\.equals must be a non-empty string/u,
    );

    await assert.rejects(
      runner.preflight({
        recipeDocument: makeSwitchRecipe(
          { value: '{{params.mode}}', equals: 'warm' },
          {
            type: 'object',
            additionalProperties: false,
            properties: { mode: { type: 'string', default: '' } },
          },
        ),
        artifactsDir: path.join(tempRoot, 'artifacts-empty-default'),
        projectRoot: tempRoot,
      }),
      /Recipe node choose: switch\.value must be a non-empty string/u,
    );

    await assert.rejects(
      runner.preflight({
        recipeDocument: makeSwitchRecipe(
          { value: '{{params.mode}}', equals: 'warm' },
          {
            type: 'object',
            additionalProperties: false,
            properties: { mode: { type: 'string', default: 'warm' } },
          },
        ),
        params: { mode: '   ' },
        artifactsDir: path.join(tempRoot, 'artifacts-whitespace-param'),
        projectRoot: tempRoot,
      }),
      /Recipe node choose: switch\.value must be a non-empty string/u,
    );

    // Output templates remain deferred until runtime when the producing node executes.
    const deferredPlan = await runner.preflight({
      recipeDocument: recipeDocument({
        probe: { action: 'wait', ms: 0, intent: 'Produce a runtime value.', next: 'choose' },
        choose: {
          action: 'switch',
          value: '{{outputs.probe.durationMs}}',
          equals: '0',
          intent: 'Branch on runtime output.',
          cases: { match: 'done' },
          default: 'done',
        },
        done: { action: 'end', status: 'pass' },
      }),
      artifactsDir: path.join(tempRoot, 'artifacts-output-template'),
      projectRoot: tempRoot,
    });
    assert.equal(deferredPlan.nodes.length, 3);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('assert_json and assert_file resolve artifactsDir paths first, fall back to projectRoot, and keep containment', async () => {
  const tempRoot = await createTempRoot();
  const outsideRoot = await createTempRoot();
  try {
    await writeJsonFile(path.join(tempRoot, 'shared.json'), { source: 'project' });
    await writeJsonFile(path.join(tempRoot, 'project-only.json'), { source: 'project-only' });
    await writeFile(path.join(tempRoot, 'project-only.txt'), 'from-project\n');
    await writeJsonFile(path.join(outsideRoot, 'outside.json'), { secret: true });
    const runner = createRecipeRunner({
      actionManifest: coreActionManifest,
      adapters: createStandardCoreAdapters(),
    });

    const runDir = path.join(tempRoot, 'run-artifacts');
    const result = await runner.run({
      recipeDocument: recipeDocument({
        write_artifacts: {
          action: 'command',
          cmd: `node -e "const fs=require('node:fs'),p=require('node:path');fs.writeFileSync(p.join(process.env.RECIPE_ARTIFACTS_DIR,'shared.json'),JSON.stringify({source:'artifacts'}));fs.writeFileSync(p.join(process.env.RECIPE_ARTIFACTS_DIR,'run-only.json'),JSON.stringify({ok:true}));fs.writeFileSync(p.join(process.env.RECIPE_ARTIFACTS_DIR,'run-only.txt'),'from-artifacts');"`,
          intent: 'Write run-local evidence files into RECIPE_ARTIFACTS_DIR.',
          next: 'check_run_only_json',
        },
        check_run_only_json: {
          action: 'assert_json',
          path: 'run-only.json',
          assert: { path: '$.ok', operator: 'eq', value: true },
          intent: 'Verify JSON written into RECIPE_ARTIFACTS_DIR via a relative path.',
          next: 'check_shared_prefers_artifacts',
        },
        check_shared_prefers_artifacts: {
          action: 'assert_json',
          path: 'shared.json',
          assert: { path: '$.source', operator: 'eq', value: 'artifacts' },
          intent: 'Verify RECIPE_ARTIFACTS_DIR takes precedence over projectRoot.',
          next: 'check_project_fallback',
        },
        check_project_fallback: {
          action: 'assert_json',
          path: 'project-only.json',
          assert: { path: '$.source', operator: 'eq', value: 'project-only' },
          intent: 'Verify project-relative JSON still resolves when absent from artifactsDir.',
          next: 'check_run_file',
        },
        check_run_file: {
          action: 'assert_file',
          path: 'run-only.txt',
          intent: 'Verify assert_file resolves run-local files from RECIPE_ARTIFACTS_DIR.',
          next: 'check_abs_artifact',
        },
        check_abs_artifact: {
          action: 'assert_json',
          path: path.join(runDir, 'run-only.json'),
          assert: { path: '$.ok', operator: 'eq', value: true },
          intent: 'Verify absolute paths inside RECIPE_ARTIFACTS_DIR are accepted.',
          next: 'done',
        },
        done: { action: 'end', status: 'pass' },
      }),
      artifactsDir: runDir,
      projectRoot: tempRoot,
    });
    assert.equal(result.status, 'pass');

    // Absolute paths outside both RECIPE_ARTIFACTS_DIR and projectRoot are rejected.
    const outsideResult = await runner.run({
      recipeDocument: createSingleActionRecipe({
        action: 'assert_json',
        path: path.join(outsideRoot, 'outside.json'),
        assert: { path: '$.secret', operator: 'eq', value: true },
      }),
      artifactsDir: path.join(tempRoot, 'outside-check'),
      projectRoot: tempRoot,
    });
    assert.equal(outsideResult.status, 'fail');
    const outsideTrace = (await readJsonFile(outsideResult.tracePath)) as Array<{ error?: string }>;
    assert.match(
      outsideTrace.find((entry) => entry.error)?.error ?? '',
      /outside the project root and RECIPE_ARTIFACTS_DIR/u,
    );

    // Symlink escapes inside RECIPE_ARTIFACTS_DIR are rejected immediately without falling back.
    const symlinkRunDir = path.join(tempRoot, 'symlink-run');
    const symlinkResult = await runner.run({
      recipeDocument: recipeDocument({
        link_outside: {
          action: 'command',
          cmd: `node -e 'require("node:fs").symlinkSync(${JSON.stringify(path.join(outsideRoot, 'outside.json'))}, require("node:path").join(process.env.RECIPE_ARTIFACTS_DIR, "escape.json"))'`,
          intent: 'Create a symlink escaping RECIPE_ARTIFACTS_DIR.',
          next: 'check_escape',
        },
        check_escape: {
          action: 'assert_json',
          path: 'escape.json',
          assert: { path: '$.secret', operator: 'eq', value: true },
          intent: 'Reject a symlink escaping RECIPE_ARTIFACTS_DIR.',
          next: 'done',
        },
        done: { action: 'end', status: 'pass' },
      }),
      artifactsDir: symlinkRunDir,
      projectRoot: tempRoot,
    });
    assert.equal(symlinkResult.status, 'fail');
    const symlinkTrace = (await readJsonFile(symlinkResult.tracePath)) as Array<{ error?: string }>;
    assert.match(
      symlinkTrace.find((entry) => entry.error)?.error ?? '',
      /resolves outside its root/u,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
    await rm(outsideRoot, { recursive: true, force: true });
  }
});
