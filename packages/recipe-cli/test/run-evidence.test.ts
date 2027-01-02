// Run evidence on a fake host and fake adapters: run options, trust input,
// suggestions, behavioral proof, execution provenance, run diagnostics, the
// recording target, the run report and live adapter scripts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ADAPTER_SDK_VERSION,
  type AdapterBrowser,
  createAdapterRegistry,
  type ProjectRuntime,
} from '@farmslot/adapter-sdk';
import {
  digestRecipeDocument,
  type RecipeActionManifestDocument,
  type RecipeArtifactManifestDocument,
  recipeTraceEntries,
} from '@farmslot/protocol';
import {
  createRecipeRunner,
  createStandardCoreAdapters,
  currentSourceWitness,
  PreparedSourceWitness,
  type RecipeArtifactFinalization,
  RecipeExecutionError,
  type RecipeRunResult,
  type SummaryDocument,
  withPreparedSourceWitness,
} from '@farmslot/recipe-runner';

import { observeRecipeCaptureSource } from '../../recipe-runner/src/evidence/comparisons.js';
import { CallTimingRecorder, withCallTimings } from '../src/harness/call-timings.js';
import { statusListing } from '../src/harness/execution-provenance.js';
import { gitOriginUrl } from '../src/harness/git-read.js';
import { newHealState } from '../src/harness/heal-bounds.js';
import {
  beginRunDiagnostics,
  captureExecutionProvenance,
  closest,
  collectRunDiagnostics,
  configureHarnessAdapters,
  configureHarnessHost,
  type ConsoleClassifier,
  createRecordingTargetProvider,
  executedBrowser,
  executionProvenanceDrift,
  explicitRecipeTrustOptions,
  finishRunDiagnostics,
  formatRunDiagnosticsForHuman,
  harnessHost,
  indexProductProvenanceArtifact,
  liveAdapterProcessTimeoutMs,
  prepareLiveAdapterScript,
  readRunDiagnosticsDocument,
  recipeCdpPorts,
  recipeRunOptionsFromCli,
  recipeTrustFailure,
  runLiveAdapterScript,
  sourceSnapshot,
  validateRuntimeProof,
  validateRuntimeProofPlan,
  verifyConsoleCapture,
  writeExecutionProvenance,
  writeRunReport,
  writeViolationReport,
} from '../src/harness/index.js';
import {
  emitHealViolation,
  runHealViolation,
  violationUserAction,
} from '../src/harness/run-engine.js';

const DEFAULT_HOST = harnessHost();
const SHOP_HOST = {
  name: 'shop-harness',
  product: 'Shop',
  envPrefix: 'SHOP_HARNESS',
  recipeEnvPrefix: 'SHOP_RECIPE',
  packageName: '@acme/shop-harness',
  packageRoot: '/opt/shop-harness',
  bin: 'bin/shop-harness',
};
const PROOF_MANIFEST = fileURLToPath(
  new URL('./fixtures/proof.action-manifest.json', import.meta.url),
);

const roots: string[] = [];
function tempRoot(prefix = 'recipe-cli-evidence-'): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.push(root);
  return root;
}

// Helper unit tests use the engine's in-memory closeout contract, never a second file writer.
function artifactContext(
  result: Pick<RecipeRunResult, 'summaryPath' | 'tracePath' | 'artifactManifestPath'> &
    Partial<RecipeRunResult>,
): RecipeArtifactFinalization {
  const summary = fs.existsSync(result.summaryPath)
    ? (JSON.parse(fs.readFileSync(result.summaryPath, 'utf8')) as SummaryDocument &
        Record<string, unknown>)
    : ({} as SummaryDocument & Record<string, unknown>);
  const manifest = JSON.parse(
    fs.readFileSync(result.artifactManifestPath, 'utf8'),
  ) as RecipeArtifactManifestDocument;
  return {
    artifactsDir: path.dirname(result.summaryPath),
    result: result as RecipeRunResult,
    summary,
    trace: fs.existsSync(result.tracePath)
      ? (recipeTraceEntries(
          JSON.parse(fs.readFileSync(result.tracePath, 'utf8')),
        ) as RecipeArtifactFinalization['trace'])
      : [],
    artifacts: () => manifest.artifacts,
    register: (entry) => {
      manifest.artifacts.push(entry);
    },
    annotateSummary: (metadata) => {
      Object.assign(summary, metadata);
    },
    annotateManifest: (metadata) => {
      Object.assign(manifest, metadata);
    },
  };
}

function fakeAdapter(id: string, extra: Partial<ProjectRuntime> = {}): ProjectRuntime {
  return {
    id,
    sdkVersion: ADAPTER_SDK_VERSION,
    headless: false,
    resolveSlotPorts() {},
    runtimeStatus: async () => ({ decision: 'ready', reasons: [] }),
    devServer: {
      label: `${id}-server`,
      describe: () => `${id} dev server`,
      stop: () => ({ kind: 'stopped', status: 0, summary: `stopped ${id}` }),
    },
    logSources: () => [],
    appLogSource: () => null,
    hints: { launch: `launch ${id}`, relaunch: `relaunch ${id}`, runtimeProbeRecovery: () => 'x' },
    actions: {
      manifestPath: () => `/manifests/${id}.json`,
      semantic: [],
      cdpTarget: { transport: 'none', probePath: '/json/version' },
    },
    harness: {
      install: { entry: 'install.mjs', fallback: 'install.mjs', node: true },
      cleanup: { entry: 'cleanup.mjs', fallback: 'cleanup.mjs', node: true },
      verify: () => ({ error: 'no verify' }),
    },
    runtimeContext: { forbiddenFields: [] },
    launch: async () => 0,
    ...extra,
  };
}

function useAdapters(...adapters: ProjectRuntime[]): void {
  const registry = createAdapterRegistry();
  for (const adapter of adapters) registry.register(adapter);
  configureHarnessAdapters(registry);
}

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
}

function checkout(prefix: string, files: Record<string, string>): string {
  const root = tempRoot(prefix);
  git(root, 'init', '-q');
  for (const [relative, contents] of Object.entries(files)) {
    const absolute = path.join(root, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, contents);
  }
  git(root, 'add', '.');
  git(
    root,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-q',
    '-m',
    'fixture',
  );
  return root;
}

const savedEnv = { ...process.env };
beforeEach(() => {
  configureHarnessHost(SHOP_HOST);
  useAdapters(fakeAdapter('web'));
});
afterEach(() => {
  configureHarnessHost(DEFAULT_HOST);
  configureHarnessAdapters(createAdapterRegistry());
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  for (const [key, value] of Object.entries(savedEnv)) process.env[key] = value;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('run options', () => {
  test('reads ports, slot, video, HUD and trust from the command line', () => {
    assert.deepEqual(
      recipeRunOptionsFromCli('web', {
        cdpPort: '9222',
        watcherPort: '8081',
        slot: 'mini-2',
        recordVideo: 'full-run',
        hud: 'hide',
        sourceTrust: 'untrusted',
        approvePlan: 'sha256:plan',
      }),
      {
        cdpPort: '9222',
        watcherPort: '8081',
        slot: 'mini-2',
        validationRuntimeDir: undefined,
        recordVideo: 'full-run',
        recordingReason: undefined,
        autoHud: false,
        source: { trust: 'untrusted', kind: 'recipe-file' },
        approval: { planDigest: 'sha256:plan' },
      },
    );
    const defaults = recipeRunOptionsFromCli('web', { recordVideo: 'step' });
    assert.equal(defaults.recordVideo, undefined);
    assert.equal(defaults.autoHud, undefined);
    assert.equal(recipeRunOptionsFromCli('web', { hud: 'show' }).autoHud, true);
  });

  test('--watcher-port is the one dev-server port option; the platform adds its options', () => {
    useAdapters(
      fakeAdapter('rn'),
      fakeAdapter('web', {
        run: { platformOptions: (cli) => ({ reuseBrowser: cli.reuseBrowser === true }) },
      }),
    );
    const options = recipeRunOptionsFromCli('web', { watcherPort: '8088', reuseBrowser: true });
    assert.equal(options.watcherPort, '8088');
    assert.deepEqual(options.platform, { reuseBrowser: true });
    assert.equal(recipeRunOptionsFromCli('rn', { metroPort: '8081' }).watcherPort, undefined);
    assert.equal('platform' in recipeRunOptionsFromCli('rn', {}), false);
  });
});

describe('recipe trust input', () => {
  test('maps explicit source provenance and exact approval', () => {
    assert.deepEqual(
      explicitRecipeTrustOptions({
        sourceTrust: 'untrusted',
        sourceKind: 'task',
        sourceName: 'pr-body',
        sourceDigest: 'sha256:source',
        approvalDigest: 'sha256:plan',
      }),
      {
        source: { trust: 'untrusted', kind: 'task', name: 'pr-body', digest: 'sha256:source' },
        approval: { planDigest: 'sha256:plan' },
      },
    );
  });

  test('omits absent trust input and applies fail-closed partial defaults', () => {
    assert.deepEqual(explicitRecipeTrustOptions({}), {});
    assert.deepEqual(explicitRecipeTrustOptions({ sourceTrust: 'untrusted' }), {
      source: { trust: 'untrusted', kind: 'recipe-file' },
    });
    assert.deepEqual(explicitRecipeTrustOptions({ sourceKind: 'task' }), {
      source: { trust: 'unknown', kind: 'task' },
    });
    assert.deepEqual(explicitRecipeTrustOptions({ approvalDigest: 'sha256:plan' }), {
      approval: { planDigest: 'sha256:plan' },
    });
  });

  test('rejects non-trust errors instead of turning unrelated failures into policy errors', () => {
    assert.equal(recipeTrustFailure(null), undefined);
    assert.equal(recipeTrustFailure('failure'), undefined);
    assert.equal(
      recipeTrustFailure({ code: 'RUN_FAILED', message: 'bad', userAction: 'retry' }),
      undefined,
    );
    assert.equal(
      recipeTrustFailure({ code: 'RECIPE_BAD', message: 7, userAction: 'retry' }),
      undefined,
    );
    assert.equal(recipeTrustFailure({ code: 'RECIPE_BAD', message: 'bad' }), undefined);
  });

  test('normalizes trust failures without exposing recipe node payloads', () => {
    assert.deepEqual(
      recipeTrustFailure({
        code: 'RECIPE_TRUST_REQUIRED',
        message: 'Approval required.',
        userAction: 'approve the plan',
        failure: {
          recipeDigest: 'sha256:plan',
          trust: 'untrusted',
          blocked: [
            {
              nodeId: 'danger',
              action: 'command',
              capabilities: ['host-exec', 7],
              origin: { kind: 'task', name: 'pr-body', path: '/secret/path' },
              adapterOrigin: {
                kind: 'custom-adapter',
                trust: 'untrusted',
                digest: 'sha256:adapter',
                path: '/secret/adapter',
              },
              cmd: 'secret command',
            },
            {
              nodeId: 'read',
              action: 'state_read',
              capabilities: ['host-read-export'],
              origin: { kind: 'task' },
            },
            { nodeId: 'unknown', action: 'custom', capabilities: [] },
            null,
            { nodeId: 7, action: 'invalid', capabilities: [] },
          ],
        },
      }),
      {
        code: 'RECIPE_TRUST_REQUIRED',
        message: 'Approval required.',
        userAction:
          'approve the plan; rerun with the same project root, artifact directory, and execution environment',
        details: {
          recipeDigest: 'sha256:plan',
          trust: 'untrusted',
          blocked: [
            {
              nodeId: 'danger',
              action: 'command',
              capabilities: ['host-exec'],
              source: 'task',
              implementation: {
                kind: 'custom-adapter',
                trust: 'untrusted',
                digest: 'sha256:adapter',
              },
            },
            {
              nodeId: 'read',
              action: 'state_read',
              capabilities: ['host-read-export'],
              source: 'task',
            },
            { nodeId: 'unknown', action: 'custom', capabilities: [], source: 'unknown' },
          ],
        },
      },
    );
  });

  test('keeps valid trust errors concise when optional details are absent or malformed', () => {
    assert.deepEqual(
      recipeTrustFailure({
        code: 'RECIPE_SOURCE_INVALID',
        message: 'Invalid source.',
        userAction: 'fix provenance',
      }),
      { code: 'RECIPE_SOURCE_INVALID', message: 'Invalid source.', userAction: 'fix provenance' },
    );
    assert.equal(
      recipeTrustFailure({
        code: 'RECIPE_APPROVAL_MISMATCH',
        message: 'Wrong approval.',
        userAction: 'approve again',
        failure: { recipeDigest: 'sha256:next', trust: 'untrusted', blocked: [] },
      })?.userAction,
      'approve again; rerun with the same project root, artifact directory, and execution environment',
    );
    assert.deepEqual(
      recipeTrustFailure({
        code: 'RECIPE_APPROVAL_MISMATCH',
        message: 'Wrong approval.',
        userAction: 'approve again',
        failure: { recipeDigest: 7, trust: false, blocked: 'invalid' },
      }),
      {
        code: 'RECIPE_APPROVAL_MISMATCH',
        message: 'Wrong approval.',
        userAction: 'approve again',
        details: {},
      },
    );
  });
});

describe('suggestions', () => {
  test('suggests the nearest candidate, counting a swap as one edit, and nothing far away', () => {
    assert.equal(closest('launc', ['launch', 'logs', 'last']), 'launch');
    assert.equal(closest('lunach', ['launch', 'run']), 'launch');
    assert.equal(closest('--categoriesx', ['--categories', '--category']), '--categories');
    assert.equal(closest('zzzzzz', ['launch', 'run']), undefined);
    assert.equal(closest('run', []), undefined);
    // Ties go to the alphabetically first candidate.
    assert.equal(closest('cat', ['bat', 'hat']), 'bat');
  });
});

describe('behavioral proof', () => {
  const command = {
    action: 'command',
    cmd: 'printf expected',
    intent: 'Execute the runtime command.',
    next: 'assert',
  };
  const assertion = {
    action: 'assert_output',
    source: 'run',
    contains: 'expected',
    proves: ['behavior'],
    intent: 'Verify runtime output.',
    next: 'done',
  };
  const done = { action: 'end', status: 'pass' };

  async function execute(nodes: Record<string, Record<string, unknown>>, teardown?: string) {
    const dir = tempRoot('runtime-proof-');
    const manifest = JSON.parse(
      fs.readFileSync(PROOF_MANIFEST, 'utf8'),
    ) as RecipeActionManifestDocument;
    const runner = createRecipeRunner({
      actionManifest: manifest,
      adapters: createStandardCoreAdapters({ actions: Object.keys(manifest.actions) }),
      runner: { source: 'worktree', name: 'Proof test', git_ref: 'a'.repeat(40) },
    });
    const recipe = {
      $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
      title: 'Runtime proof test',
      proofTargets: [
        { id: 'behavior', claim: 'Command produces expected runtime output' },
        ...(teardown ? [{ id: 'cleanup', claim: 'Owned file is removed during teardown' }] : []),
      ],
      workflow: { entry: 'run', nodes, ...(teardown ? { teardown } : {}) },
    };
    await runner.run({
      recipeDocument: recipe,
      artifactsDir: dir,
      projectRoot: dir,
      source: { kind: 'operator', trust: 'trusted', name: 'Test' },
    });
    const read = (file: string) => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    const manifestFile = read('artifact-manifest.json') as { artifacts: { path: string }[] };
    return {
      recipe,
      summary: read('summary.json'),
      trace: read('trace.json'),
      manifest: manifestFile,
      recipeResolution: read('recipe-resolution.json'),
      resolvedRecipes: {},
      artifactPaths: [
        'recipe.json',
        'summary.json',
        'trace.json',
        'artifact-manifest.json',
        'recipe-resolution.json',
        ...manifestFile.artifacts.map((item) => item.path),
      ],
    } as unknown as Parameters<typeof validateRuntimeProof>[0];
  }

  test('accepts executed output assertions and refuses a missing smoke target', async () => {
    const bundle = await execute({ run: command, assert: assertion, done });
    validateRuntimeProof(bundle, 'behavior');
    assert.throws(() => validateRuntimeProof(bundle, 'missing'), /Smoke target/u);
  });

  test('visual live proof requires a capture of its own proof step and observed intent HUD', async () => {
    const bundle = await execute({ run: command, assert: assertion, done });
    const manifest = bundle.manifest as RecipeArtifactManifestDocument;
    const observation = { visible: true, intent: assertion.intent };
    const capture = (
      before: unknown = observation,
      after: unknown = observation,
      nodeId = 'assert',
    ) => ({
      ...bundle,
      manifest: {
        ...manifest,
        artifacts: [
          ...manifest.artifacts,
          {
            path: 'proof.png',
            type: 'screenshot',
            nodeId,
            metadata: { hud: { before, after } },
          },
        ],
      },
      artifactPaths: [...(bundle.artifactPaths ?? []), 'proof.png'],
    });
    const required = { captureRequired: true, hudRequired: true };
    assert.throws(
      () => validateRuntimeProof(bundle, 'behavior', undefined, required),
      /no capture/,
    );
    assert.deepEqual(validateRuntimeProof(capture(), 'behavior', undefined, required), [
      'proof.png',
    ]);
    assert.throws(
      () => validateRuntimeProof(capture(null), 'behavior', undefined, required),
      /rendered intent HUD/,
    );
    assert.throws(
      () =>
        validateRuntimeProof(
          capture(observation, { ...observation, visible: false }),
          'behavior',
          undefined,
          required,
        ),
      /rendered intent HUD/,
    );
    assert.throws(
      () =>
        validateRuntimeProof(
          capture({ ...observation, intent: 'Another step' }),
          'behavior',
          undefined,
          required,
        ),
      /rendered intent HUD/,
    );
    assert.throws(
      () =>
        validateRuntimeProof(
          capture(observation, observation, 'run'),
          'behavior',
          undefined,
          required,
        ),
      /no capture/,
    );
    assert.deepEqual(
      validateRuntimeProof(capture(null, null), 'behavior', undefined, { captureRequired: true }),
      ['proof.png'],
    );
  });

  test('live HUD proof rejects a truncated intent in a retained package', async () => {
    // Retained packages can predate authoring limits; the complete traced intent must be visible.
    const intent =
      'Verify the selected controller reports the expected state after the requested operation and retain the complete observed result so the reviewer can check the same account, network and selected target against the assertion.';
    const bundle = await execute({ run: command, assert: { ...assertion, intent }, done });
    const manifest = bundle.manifest as RecipeArtifactManifestDocument;
    const hud = {
      before: { visible: true, intent },
      after: { visible: true, intent },
    };
    manifest.artifacts.push({
      path: 'proof.png',
      type: 'screenshot',
      nodeId: 'assert',
      metadata: { hud },
    });
    const captured = { ...bundle, artifactPaths: [...(bundle.artifactPaths ?? []), 'proof.png'] };
    const required = { captureRequired: true, hudRequired: true };
    assert.deepEqual(validateRuntimeProof(captured, 'behavior', undefined, required), [
      'proof.png',
    ]);
    hud.after.intent = `${intent.slice(0, 179)}…`;
    assert.throws(
      () => validateRuntimeProof(captured, 'behavior', undefined, required),
      /rendered intent HUD/,
    );
  });

  test('live conformance requires an executed cleanup assertion in authored teardown', async () => {
    const bundle = await execute(
      {
        run: {
          ...command,
          cmd: `node -e 'require("node:fs").writeFileSync("owned.txt", "owned"); console.log("expected")'`,
        },
        assert: assertion,
        done,
        cleanup: {
          action: 'command',
          cmd: `node -e 'const fs=require("node:fs");fs.unlinkSync("owned.txt");console.log(fs.existsSync("owned.txt") ? "still owned" : "cleaned")'`,
          intent: 'Remove the owned file and observe its absence',
          next: 'cleanup-check',
        },
        'cleanup-check': {
          action: 'assert_output',
          source: 'cleanup',
          contains: 'cleaned',
          proves: ['cleanup'],
          intent: 'Verify the owned file was removed',
          next: 'closed',
        },
        closed: done,
      },
      'cleanup',
    );
    validateRuntimeProof(bundle, 'behavior', 'cleanup');
    assert.deepEqual(
      validateRuntimeProofPlan(
        bundle.recipe as Parameters<typeof validateRuntimeProofPlan>[0],
        new Map(),
        'cleanup',
      ),
      [],
    );
    assert.throws(
      () => validateRuntimeProof(bundle, 'behavior', 'behavior'),
      /no executed cleanup assertion/u,
    );
    const missing = await execute({ run: command, assert: assertion, done });
    assert.throws(
      () => validateRuntimeProof(missing, 'behavior', 'behavior'),
      /no executed cleanup assertion/u,
    );
    assert.equal(
      validateRuntimeProofPlan(
        missing.recipe as Parameters<typeof validateRuntimeProofPlan>[0],
        new Map(),
        'behavior',
      )[0]?.code,
      'proof.teardown_assertion_missing',
    );
  });

  test('rejects an action-only proof before execution', async () => {
    await assert.rejects(
      execute({ run: { ...command, proves: ['behavior'], next: 'done' }, done }),
      /observation-bound expectation/,
    );
  });

  test('rejects failed runtime assertions', async () => {
    const bundle = await execute({
      run: command,
      assert: { ...assertion, contains: 'absent' },
      done,
    });
    assert.throws(() => validateRuntimeProof(bundle, 'behavior'));
  });

  test('accepts either executed assertion branch for the same proof target', async () => {
    const bundle = await execute({
      run: { ...command, next: 'choose' },
      choose: {
        action: 'switch',
        value: 'left',
        equals: 'left',
        cases: { match: 'left' },
        default: 'right',
        intent: 'Select the applicable assertion.',
      },
      left: assertion,
      right: { ...assertion, contains: 'not-selected' },
      done,
    });
    validateRuntimeProof(bundle, 'behavior');
  });

  const target = { id: 'market', claim: 'The selected market is displayed.' };
  const observe = {
    action: 'command',
    cmd: 'printf ETH',
    intent: 'Read market state.',
    next: 'check',
  };
  const check = {
    action: 'assert_output',
    source: 'observe',
    contains: 'ETH',
    proves: ['market'],
    intent: 'Assert selected market.',
    next: 'done',
  };
  const press = { action: 'ui.press', test_id: 'market-ETH', intent: 'Open ETH.', next: 'check' };
  const wait = {
    action: 'ui.wait_for',
    text: 'ETH',
    proves: ['market'],
    intent: 'Observe ETH after selection.',
    next: 'done',
  };
  type PlanNode = Parameters<typeof validateRuntimeProofPlan>[0]['workflow']['nodes'][string];
  function plan(
    nodes: Record<string, Record<string, unknown>>,
    proofTargets = [target],
    teardown?: string,
  ) {
    return {
      proofTargets,
      workflow: {
        entry: Object.keys(nodes)[0]!,
        ...(teardown ? { teardown } : {}),
        nodes: nodes as unknown as Record<string, PlanNode>,
      },
    };
  }
  function rejects(
    document: ReturnType<typeof plan>,
    documents?: Map<string, ReturnType<typeof plan>>,
  ) {
    assert.equal(
      validateRuntimeProofPlan(document, documents)[0]?.code,
      'proof.no_runtime_assertion',
    );
  }

  test('plan: an output assertion over an observation is eligible, legacy node source too', () => {
    assert.deepEqual(validateRuntimeProofPlan(plan({ observe, check, done })), []);
    assert.deepEqual(
      validateRuntimeProofPlan(
        plan({ observe, check: { ...check, source: undefined, node: 'observe' }, done }),
      ),
      [],
    );
  });

  test('plan: missing targets, bindings and command-only bindings fail', () => {
    assert.equal(validateRuntimeProofPlan(plan({ done }, []))[0]?.code, 'proof.targets_missing');
    rejects(plan({ observe, check: { ...check, proves: undefined }, done }));
    rejects(plan({ observe: { ...observe, proves: ['market'], next: 'done' }, done }));
    rejects(plan({ check, done }));
    rejects(plan({ observe: { action: 'wait', next: 'check' }, check, done }));
  });

  test('plan: a UI wait needs an earlier input, navigation or presence check', () => {
    const absent = { ...wait, expected: 'absent' };
    const open = { action: 'ui.navigate', next: 'check' };
    const shown = { action: 'ui.wait_for', text: 'Markets', next: 'check' };
    rejects(plan({ check: wait, done }));
    rejects(plan({ check: absent, done }));
    rejects(plan({ observe: shown, check: wait, done }));
    rejects(plan({ observe: { ...shown, expected: '{{params.state}}' }, check: absent, done }));
    assert.deepEqual(validateRuntimeProofPlan(plan({ press, check: wait, done })), []);
    assert.deepEqual(validateRuntimeProofPlan(plan({ observe: open, check: wait, done })), []);
    assert.deepEqual(validateRuntimeProofPlan(plan({ observe: shown, check: absent, done })), []);
  });

  test('plan: a UI wait before its only input is refused, also inside a call and in teardown', () => {
    const early = {
      check: { ...wait, next: 'press' },
      press: { ...press, next: 'done' },
      done,
    };
    rejects(plan(early));
    const [finding] = validateRuntimeProofPlan(plan(early));
    assert.match(finding!.message, /earlier ui\.navigate or UI input action/u);

    const root = plan({
      child: { action: 'call', ref: 'test.child', proves: ['market'], next: 'done' },
      done,
    });
    const unbound = { ...wait, proves: undefined };
    rejects(
      root,
      new Map([['test.child', plan({ ...early, check: { ...unbound, next: 'press' } }, [])]]),
    );
    assert.deepEqual(
      validateRuntimeProofPlan(
        root,
        new Map([['test.child', plan({ press, check: unbound, done }, [])]]),
      ),
      [],
    );

    const cleanup = (first: Record<string, unknown>) =>
      validateRuntimeProofPlan(
        plan(
          {
            first: { ...first, next: 'done' },
            done,
            check: { ...wait, next: 'closed' },
            closed: done,
          },
          [target],
          'check',
        ),
        new Map(),
        'market',
      ).map(({ code }) => code);
    assert.deepEqual(cleanup(press), []);
    assert.deepEqual(cleanup(observe), [
      'proof.no_runtime_assertion',
      'proof.teardown_assertion_missing',
    ]);
  });

  test('live proof replays the rule the package was recorded under', async () => {
    const bundle = await execute({ run: command, assert: assertion, done });
    const steps = [
      ['open', { action: 'ui.navigate', target: 'home', intent: 'Open markets.', next: 'check' }],
      ['check', { ...wait, proves: ['behavior'], next: 'press' }],
      ['press', { ...press, next: 'done' }],
      ['done', done],
    ] as const;
    const nodes = Object.fromEntries(steps);
    const recipe = {
      ...Object(bundle.recipe),
      workflow: { entry: 'open', nodes },
    };
    const digest = digestRecipeDocument(recipe);
    const input = {
      ...bundle,
      recipe,
      recipeResolution: {
        schema_version: 1,
        root: { ref: '$root', digest },
        dependencies: [],
        edges: [],
      },
      summary: { ...Object(bundle.summary), total: 4, passed: 4 },
      trace: steps.map(([nodeId, node]) => ({
        nodeId,
        ok: true,
        output: {},
        ...node,
      })),
      manifest: { version: 1, artifacts: [] },
      artifactPaths: undefined,
    };
    const check = (version?: unknown) => () =>
      validateRuntimeProof({
        ...input,
        ...(version === undefined ? {} : { invocation: { proofInferenceVersion: version } }),
      });
    for (const version of [3, 4, 5]) assert.doesNotThrow(check(version));
    for (const version of [undefined, 2])
      assert.throws(check(version), /behavior has no executed runtime assertion/u);
    for (const version of [0, null, 6])
      assert.throws(check(version), /Unsupported proof inference version/u);
  });

  test('plan: calls bind parent targets to nested assertions; JSON needs a path', () => {
    const leaf = plan({ observe, check: { ...check, proves: undefined }, done }, []);
    const middle = plan({ child: { action: 'call', ref: 'test.leaf', next: 'done' }, done }, []);
    const root = plan({
      child: { action: 'call', ref: 'test.middle', proves: ['market'], next: 'done' },
      done,
    });
    assert.deepEqual(
      validateRuntimeProofPlan(
        root,
        new Map([
          ['test.middle', middle],
          ['test.leaf', leaf],
        ]),
      ),
      [],
    );
    rejects(
      root,
      new Map([
        ['test.middle', middle],
        ['test.leaf', plan({ observe, done }, [])],
      ]),
    );
    assert.deepEqual(
      validateRuntimeProofPlan(
        plan({
          check: {
            action: 'assert_json',
            path: 'proof.json',
            assert: { operator: 'exists' },
            proves: ['market'],
          },
          done,
        }),
      ),
      [],
    );
    rejects(plan({ check: { action: 'assert_json', proves: ['market'] }, done }));
  });
});

describe('execution provenance', () => {
  const recipeDocument = {
    $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
    title: 'Smoke',
    description: 'Complete without actions.',
    workflow: { entry: 'done', nodes: { done: { action: 'end', status: 'pass' } } },
  };

  test('writes the record without a package, and surfaces registration failure', async () => {
    const artifactsDir = path.join(tempRoot(), 'artifacts');
    const provenancePath = await writeExecutionProvenance(artifactsDir, [], []);
    assert.deepEqual(JSON.parse(fs.readFileSync(provenancePath, 'utf8')), {
      schemaVersion: 1,
      valid: true,
      snapshots: [],
      drift: [],
    });
    await assert.rejects(
      writeExecutionProvenance(artifactsDir, [], [], {
        register() {
          throw new Error('finalization closed');
        },
      } as unknown as RecipeArtifactFinalization),
      /finalization closed/u,
    );
  });

  test('a snapshot reads each Git root with one git process and still sees every edit', async () => {
    const root = checkout('provenance-status-', {
      'app/a.txt': 'one\n',
      'app/spaced name é.txt': 'two\n',
      'app/tool.sh': 'echo hi\n',
    });
    const recorder = new CallTimingRecorder();
    const seen = new Set<string>();
    const snapshot = async (label: string, gitAtMost: number) => {
      const before = recorder.snapshot().work.git;
      const fingerprint = await withCallTimings(recorder, async () => sourceSnapshot(root)).then(
        (source) => source.sourceFingerprint,
      );
      assert.ok(recorder.snapshot().work.git - before <= gitAtMost, `${label}: git processes`);
      assert.equal(seen.has(fingerprint), false, `${label}: the edit changes the fingerprint`);
      seen.add(fingerprint);
    };
    await snapshot('clean', 2); // the work-tree lookup, once, plus status
    fs.writeFileSync(path.join(root, 'app', 'a.txt'), 'uno\n');
    await snapshot('tracked edit', 1);
    fs.writeFileSync(path.join(root, 'app', 'a.txt'), 'une\n');
    await snapshot('second edit of a modified file', 1);
    fs.writeFileSync(path.join(root, 'app', 'spaced name é.txt'), 'deux\n');
    await snapshot('quoted path edit', 1);
    fs.chmodSync(path.join(root, 'app', 'tool.sh'), 0o755);
    await snapshot('mode change', 1);
    fs.writeFileSync(path.join(root, 'app', 'new.txt'), 'new\n');
    await snapshot('untracked file', 1);
    fs.writeFileSync(path.join(root, 'app', 'new.txt'), 'newer\n');
    await snapshot('untracked edit', 1);
    // A new directory is listed collapsed, so the untracked listing reads its files.
    fs.mkdirSync(path.join(root, 'fresh'));
    fs.writeFileSync(path.join(root, 'fresh', 'inside.txt'), 'in\n');
    await snapshot('untracked directory', 3);
    fs.writeFileSync(path.join(root, 'fresh', 'inside.txt'), 'inner\n');
    await snapshot('edit inside an untracked directory', 3);
    fs.rmSync(path.join(root, 'app', 'a.txt'));
    await snapshot('deletion', 3);
  });

  test('sees a submodule commit even when the submodule is configured as ignored', async () => {
    const sub = checkout('provenance-sub-', { 'sub.txt': 'sub\n' });
    const root = checkout('provenance-super-', { 'app.txt': 'app\n' });
    execFileSync(
      'git',
      ['-C', root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'sub'],
      { stdio: 'ignore' },
    );
    git(
      root,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '-qm',
      'submodule',
    );
    git(root, 'config', 'submodule.sub.ignore', 'all');
    const before = sourceSnapshot(root).sourceFingerprint;
    git(
      path.join(root, 'sub'),
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '--allow-empty',
      '-qm',
      'moved',
    );
    assert.notEqual(sourceSnapshot(root).sourceFingerprint, before);
  });

  test('follows a work-tree rename to the renamed file', async () => {
    const lines = Array.from({ length: 20 }, (_, index) => `line ${index}`);
    const root = checkout('provenance-rename-', { 'old.txt': `${lines.join('\n')}\n` });
    fs.renameSync(path.join(root, 'old.txt'), path.join(root, 'new.txt'));
    git(root, 'add', '-N', 'new.txt');
    const before = sourceSnapshot(root).sourceFingerprint;
    // Still similar enough to stay a rename, so the listing reads the same.
    fs.writeFileSync(path.join(root, 'new.txt'), `${['edited', ...lines.slice(1)].join('\n')}\n`);
    assert.notEqual(sourceSnapshot(root).sourceFingerprint, before);
  });

  test('refuses an untracked symbolic link as the diff always has', async () => {
    const root = checkout('provenance-link-', { 'app.txt': 'app\n' });
    fs.symlinkSync(path.join(root, 'app.txt'), path.join(root, 'link.txt'));
    assert.throws(() => sourceSnapshot(root), /symbolic link/u);
  });

  test('a status path that is not valid UTF-8 leaves the fingerprint to the diff', () => {
    assert.equal(statusListing(Buffer.from('? caf\u00e9.txt\0', 'utf8')), '? caf\u00e9.txt\0');
    assert.equal(
      statusListing(Buffer.from([0x3f, 0x20, 0xff, 0x2e, 0x74, 0x78, 0x74, 0x00])),
      undefined,
    );
  });

  test('hashes an installed runner package once per version and again after an edit', () => {
    const previous = process.env.FARMSLOT_RECIPE_CACHE_DIR;
    const cache = tempRoot('provenance-cache-');
    process.env.FARMSLOT_RECIPE_CACHE_DIR = cache;
    try {
      const runner = path.join(
        tempRoot('provenance-installed-'),
        'node_modules',
        '@acme',
        'harness',
      );
      fs.mkdirSync(path.join(runner, 'dist'), { recursive: true });
      fs.writeFileSync(
        path.join(runner, 'package.json'),
        JSON.stringify({ name: '@acme/harness', version: '1.0.0' }),
      );
      fs.writeFileSync(path.join(runner, 'dist', 'index.js'), 'export const v = 1;\n');
      const fingerprint = () =>
        sourceSnapshot(runner, undefined, [], ['dist', 'package.json']).sourceFingerprint;
      const first = fingerprint();
      const records = path.join(cache, 'provenance');
      const [record] = fs.existsSync(records) ? fs.readdirSync(records) : [];
      assert.ok(record, 'the fingerprint is cached for the installed version');
      // While no file changed, the cached hash is reused: a planted value comes back.
      const file = path.join(records, record);
      const cached = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      fs.writeFileSync(file, JSON.stringify({ ...cached, fingerprint: 'planted' }));
      assert.equal(fingerprint(), 'planted');
      // An edit in place changes a file's size or time, so the bytes are hashed again.
      fs.writeFileSync(path.join(runner, 'dist', 'index.js'), 'export const v = 22;\n');
      const edited = fingerprint();
      assert.notEqual(edited, 'planted');
      assert.notEqual(edited, first);
    } finally {
      if (previous === undefined) delete process.env.FARMSLOT_RECIPE_CACHE_DIR;
      else process.env.FARMSLOT_RECIPE_CACHE_DIR = previous;
    }
  });

  test('a colocated library ignores generated output but still binds its recipe source', async () => {
    const product = tempRoot('colocated-library-');
    const recipePath = path.join(product, 'smoke.recipe.json');
    fs.writeFileSync(recipePath, JSON.stringify(recipeDocument));
    const artifacts = path.join(product, 'artifacts');
    const input = {
      adapter: 'web',
      projectRoot: product,
      recipeDocument,
      recipePath,
      librarySources: [{ name: 'local', root: product }],
      runnerRoot: product,
      runnerIncludes: ['smoke.recipe.json'],
      excludedProductRoots: [artifacts],
    };
    const start = await captureExecutionProvenance(input, 'start');
    fs.mkdirSync(artifacts);
    fs.writeFileSync(path.join(artifacts, 'trace.json'), '{}');
    assert.deepEqual(
      executionProvenanceDrift(start, await captureExecutionProvenance(input, 'end')),
      [],
    );
    fs.writeFileSync(recipePath, JSON.stringify({ ...recipeDocument, title: 'Changed source' }));
    const drift = executionProvenanceDrift(start, await captureExecutionProvenance(input, 'end'));
    assert.ok(drift.some((entry) => entry.field === 'libraries[0].sourceFingerprint'));
  });

  test('fallback keeps execution origin reads fresh after configuration changes', async () => {
    process.env.FARMSLOT_RECIPE_CACHE_DIR = tempRoot('prepared-cache-');
    const product = checkout('fallback-origin-', { 'source.txt': 'first' });
    const output = path.join(product, 'unignored-output');
    fs.mkdirSync(output);
    git(product, 'config', 'remote.origin.url', 'https://example.invalid/first');
    await withPreparedSourceWitness(async () => {
      assert.equal(gitOriginUrl(product), 'https://example.invalid/first');
      sourceSnapshot(product, undefined, [output]);
      assert.equal(currentSourceWitness()!.reusable, false);
      git(product, 'config', 'remote.origin.url', 'https://example.invalid/other');
      currentSourceWitness()!.checkpoint();
      assert.equal(gitOriginUrl(product), 'https://example.invalid/other');
    });
  });

  test('installed packages inside Git keep ancestor rule changes fresh', async () => {
    process.env.FARMSLOT_RECIPE_CACHE_DIR = tempRoot('prepared-cache-');
    const product = checkout('nested-installed-', {
      '.gitignore': 'node_modules/\n',
      'source.txt': 'first',
    });
    const installed = path.join(product, 'node_modules/provider');
    fs.mkdirSync(installed, { recursive: true });
    fs.writeFileSync(path.join(installed, 'package.json'), '{"name":"provider","version":"1.0.0"}');
    fs.writeFileSync(path.join(installed, 'provider.js'), 'export const value=1;');
    await withPreparedSourceWitness(async () => {
      const first = sourceSnapshot(installed);
      fs.writeFileSync(path.join(product, '.gitignore'), '');
      currentSourceWitness()!.checkpoint();
      assert.notEqual(sourceSnapshot(installed).sourceFingerprint, first.sourceFingerprint);
      assert.equal(currentSourceWitness()!.measurements.length, 0);
    });
  });

  test('nested capture source keeps repository-wide sibling freshness', async () => {
    const product = checkout('capture-sibling-', { 'app/a.txt': 'first', 'other/b.txt': 'first' });
    await withPreparedSourceWitness(async () => {
      const before = await observeRecipeCaptureSource(path.join(product, 'app'));
      assert.equal(before.sourceDirty, false);
      fs.writeFileSync(path.join(product, 'other/b.txt'), 'changed');
      const after = await observeRecipeCaptureSource(path.join(product, 'app'));
      assert.equal(after.sourceDirty, true);
      assert.equal(currentSourceWitness()!.measurements.length, 0);
    });
  });

  test('unignored output history retains fresh checks without a witness scan', async () => {
    process.env.FARMSLOT_RECIPE_CACHE_DIR = tempRoot('prepared-cache-');
    for (const gitBacked of [false, true]) {
      const product = gitBacked
        ? checkout('unignored-output-', { 'source.txt': 'first' })
        : tempRoot('unignored-output-');
      if (!gitBacked) fs.writeFileSync(path.join(product, 'source.txt'), 'first');
      if (gitBacked) git(product, 'config', 'core.excludesFile', '/dev/null');
      const output = path.join(product, 'execution-output');
      fs.mkdirSync(output);
      await withPreparedSourceWitness(async () => {
        const first = sourceSnapshot(product, undefined, [output]);
        for (let n = 0; n < 100; n++) fs.writeFileSync(path.join(output, n + '.json'), '{}');
        currentSourceWitness()!.checkpoint();
        assert.deepEqual(sourceSnapshot(product, undefined, [output]), first);
        assert.equal(currentSourceWitness()!.measurements.length, 0);
        fs.writeFileSync(path.join(product, 'source.txt'), 'changed');
        assert.notEqual(
          sourceSnapshot(product, undefined, [output]).sourceFingerprint,
          first.sourceFingerprint,
        );
      });
    }
  });

  test('ignored compiled runner inputs retain fresh legacy drift checks', async () => {
    process.env.FARMSLOT_RECIPE_CACHE_DIR = tempRoot('prepared-cache-');
    const runner = checkout('ignored-runner-', {
      '.gitignore': 'dist/\n',
      'src/runner.ts': 'first',
    });
    fs.mkdirSync(path.join(runner, 'dist'));
    fs.writeFileSync(path.join(runner, 'dist/runner.js'), 'first');
    await withPreparedSourceWitness(async () => {
      const first = sourceSnapshot(runner, undefined, [], ['dist']);
      fs.writeFileSync(path.join(runner, 'dist/runner.js'), 'changed');
      currentSourceWitness()!.checkpoint();
      assert.notEqual(
        sourceSnapshot(runner, undefined, [], ['dist']).sourceFingerprint,
        first.sourceFingerprint,
      );
      assert.equal(currentSourceWitness()!.measurements.length, 0);
    });
  });

  test('an origin change invalidates the prepared origin across a source checkpoint', async () => {
    process.env.FARMSLOT_RECIPE_CACHE_DIR = tempRoot('prepared-cache-');
    const product = checkout('prepared-origin-', { 'app/value.ts': 'first\n' });
    git(product, 'config', 'remote.origin.url', 'https://example.invalid/first');
    await withPreparedSourceWitness(async () => {
      assert.equal(gitOriginUrl(product), 'https://example.invalid/first');
      git(product, 'config', 'remote.origin.url', 'https://example.invalid/other');
      currentSourceWitness()!.checkpoint();
      assert.equal(gitOriginUrl(product), 'https://example.invalid/other');
    });
  });

  test('a prepared execution retains fresh boundaries inside another witness context', async () => {
    process.env.FARMSLOT_RECIPE_CACHE_DIR = tempRoot('prepared-cache-');
    const product = checkout('prepared-owner-', { 'app/value.ts': 'first\n' });
    const input = {
      adapter: 'web',
      projectRoot: product,
      recipeDocument,
      runnerRoot: product,
      runnerIncludes: ['app'],
    };
    const owner = new PreparedSourceWitness();
    const foreign = new PreparedSourceWitness();
    const start = await captureExecutionProvenance(input, 'start', owner);
    await withPreparedSourceWitness(async () => {
      sourceSnapshot(product, 'web');
      fs.writeFileSync(path.join(product, 'app/value.ts'), 'changed\n');
      const end = await captureExecutionProvenance(input, 'end', owner);
      assert.ok(
        executionProvenanceDrift(start, end).some(
          (drift) => drift.field === 'product.sourceFingerprint',
        ),
      );
      assert.equal(currentSourceWitness(), foreign);
    }, foreign);
  });

  test('symlinked exclusions cannot reuse an unexcluded source identity', async () => {
    process.env.FARMSLOT_RECIPE_CACHE_DIR = tempRoot('prepared-cache-');
    const product = checkout('prepared-exclusion-', { 'src/value.ts': 'first\n' });
    const alias = path.join(tempRoot('prepared-alias-'), 'evidence');
    fs.symlinkSync(path.join(product, 'src'), alias);
    fs.writeFileSync(path.join(product, 'src/value.ts'), 'changed\n');
    await withPreparedSourceWitness(async () => {
      const excluded = sourceSnapshot(product, undefined, [alias]);
      const included = sourceSnapshot(product);
      assert.notEqual(excluded.sourceFingerprint, included.sourceFingerprint);
      assert.match(included.status, /src\/value.ts/u);
    });
  });

  test('records stable snapshots, then recipe, library and product drift', async () => {
    const product = checkout('provenance-product-', { 'app/value.ts': 'export const v = 1;\n' });
    const library = checkout('provenance-library-', { 'recipes/smoke.recipe.json': '{}\n' });
    const runner = checkout('provenance-runner-', { 'src/runner.ts': 'export const r = 1;\n' });
    const recipePath = path.join(product, 'smoke.recipe.json');
    fs.writeFileSync(recipePath, `${JSON.stringify(recipeDocument)}\n`);
    const input = {
      adapter: 'web',
      projectRoot: product,
      recipeDocument,
      recipePath,
      librarySources: [{ name: 'team', root: library }],
      runnerRoot: runner,
      runnerIncludes: ['src'],
    };
    const start = await captureExecutionProvenance(input, 'start');
    const preExecute = await captureExecutionProvenance(input, 'pre-execute');
    assert.deepEqual(executionProvenanceDrift(start, preExecute), []);
    assert.equal(start.product.head, git(product, 'rev-parse', 'HEAD'));
    assert.equal(start.libraries[0]?.head, git(library, 'rev-parse', 'HEAD'));

    fs.writeFileSync(path.join(product, 'app/value.ts'), 'export const v = 2;\n');
    fs.writeFileSync(path.join(library, 'recipes/smoke.recipe.json'), '{"changed":true}\n');
    git(library, 'add', '.');
    git(library, '-c', 'user.name=T', '-c', 'user.email=t@e.invalid', 'commit', '-q', '-m', 'x');
    fs.writeFileSync(recipePath, `${JSON.stringify({ ...recipeDocument, title: 'Changed' })}\n`);
    const end = await captureExecutionProvenance(input, 'end');
    const fields = executionProvenanceDrift(start, end).map((entry) => entry.field);
    for (const field of [
      'recipeDigest',
      'product.status',
      'product.sourceFingerprint',
      'libraries[0].head',
      'libraries[0].sourceFingerprint',
    ])
      assert.ok(fields.includes(field), field);

    const artifactsDir = path.join(product, 'artifacts');
    fs.mkdirSync(artifactsDir);
    const manifestPath = path.join(artifactsDir, 'artifact-manifest.json');
    fs.writeFileSync(manifestPath, '{"artifacts":[]}\n');
    const context = artifactContext({
      summaryPath: path.join(artifactsDir, 'summary.json'),
      tracePath: path.join(artifactsDir, 'trace.json'),
      artifactManifestPath: manifestPath,
    });
    const provenancePath = await writeExecutionProvenance(
      artifactsDir,
      [start, end],
      executionProvenanceDrift(start, end),
      context,
    );
    assert.equal(JSON.parse(fs.readFileSync(provenancePath, 'utf8')).valid, false);
    assert.deepEqual(context.artifacts()[0].metadata, {
      valid: false,
      errorCode: 'PROVENANCE_DRIFT',
    });
  });

  test('binds only the included runner paths, and the command helpers', async () => {
    const product = checkout('provenance-product-', { 'app/value.ts': 'export const v = 1;\n' });
    const runner = checkout('provenance-runner-', {
      'src/runner.ts': 'export const r = 1;\n',
      'docs/notes.md': 'notes\n',
    });
    const helperPath = path.join(product, 'temp', 'tasks', 'wait.mjs');
    fs.mkdirSync(path.dirname(helperPath), { recursive: true });
    fs.writeFileSync(helperPath, 'export const proof = 1;\n');
    const input = {
      adapter: 'web',
      projectRoot: product,
      recipeDocument,
      runnerRoot: runner,
      runnerIncludes: ['src'],
      helperPaths: [helperPath],
    };
    const start = await captureExecutionProvenance(input, 'start');
    assert.equal(start.helpers[0]?.path, 'temp/tasks/wait.mjs');
    fs.writeFileSync(path.join(runner, 'docs/notes.md'), 'changed\n');
    assert.deepEqual(
      executionProvenanceDrift(start, await captureExecutionProvenance(input, 'pre-execute')),
      [],
    );
    fs.writeFileSync(path.join(runner, 'src/runner.ts'), 'export const r = 2;\n');
    fs.writeFileSync(helperPath, 'export const proof = 2;\n');
    const fields = executionProvenanceDrift(
      start,
      await captureExecutionProvenance(input, 'end'),
    ).map((entry) => entry.field);
    for (const field of [
      'runner.status',
      'runner.sourceFingerprint',
      'helpers[0].sourceFingerprint',
    ])
      assert.ok(fields.includes(field), field);
  });

  test('nested product provenance excludes ignored native dependencies and detects source drift', async () => {
    const repository = checkout('provenance-monorepo-', {
      '.gitignore': 'apps/mobile/ios/Pods/\n',
      'apps/mobile/src/value.ts': 'export const value = 1;\n',
      'runner/index.ts': 'export const runner = 1;\n',
    });
    const product = path.join(repository, 'apps/mobile');
    const dependency = path.join(tempRoot('provenance-dependency-'), 'native.framework');
    fs.writeFileSync(dependency, 'installed dependency');
    const pods = path.join(product, 'ios/Pods');
    fs.mkdirSync(pods, { recursive: true });
    fs.symlinkSync(dependency, path.join(pods, 'native.framework'));
    const input = {
      adapter: 'web',
      projectRoot: product,
      recipeDocument,
      runnerRoot: repository,
      runnerIncludes: ['runner'],
    };
    const start = await captureExecutionProvenance(input, 'start');
    fs.writeFileSync(dependency, 'refreshed installed dependency');
    assert.deepEqual(
      executionProvenanceDrift(start, await captureExecutionProvenance(input, 'pre-execute')),
      [],
    );
    fs.writeFileSync(path.join(product, 'src/value.ts'), 'export const value = 2;\n');
    assert.ok(
      executionProvenanceDrift(start, await captureExecutionProvenance(input, 'end')).some(
        (entry) => entry.field === 'product.sourceFingerprint',
      ),
    );
    const helper = path.join(pods, 'helper.mjs');
    fs.symlinkSync(dependency, helper);
    await assert.rejects(
      captureExecutionProvenance({ ...input, helperPaths: [helper] }, 'start'),
      /symbolic link/u,
    );
  });

  test('the runner defaults to the host package root', async () => {
    const runner = checkout('provenance-host-', { 'bin/shop-harness': '#!/bin/sh\n' });
    configureHarnessHost({ ...SHOP_HOST, packageRoot: runner });
    const snapshot = await captureExecutionProvenance(
      { adapter: 'web', projectRoot: tempRoot(), recipeDocument, runnerIncludes: ['bin'] },
      'start',
    );
    assert.equal(snapshot.runner.head, git(runner, 'rev-parse', 'HEAD'));
    assert.equal(snapshot.product.status, 'not-a-git-checkout');
  });

  test('excludes operation records through a checkout alias, not product changes', async () => {
    const product = checkout('provenance-observed-', {
      'app/value.ts': 'export const v = 1;\n',
      'temp/recipe/runtime/operations/record.json': '{}\n',
    });
    const alias = path.join(tempRoot('provenance-alias-'), 'checkout');
    fs.symlinkSync(product, alias, 'dir');
    const observations = path.join(alias, 'temp/recipe/runtime/operations');
    const input = {
      adapter: 'web',
      projectRoot: alias,
      recipeDocument,
      excludedProductRoots: [observations],
      runnerRoot: product,
      runnerIncludes: ['app'],
    };
    const start = await captureExecutionProvenance(input, 'start');
    fs.writeFileSync(path.join(observations, 'record.json'), '{"updated":true}\n');
    assert.deepEqual(
      executionProvenanceDrift(start, await captureExecutionProvenance(input, 'pre-execute')),
      [],
    );
    fs.writeFileSync(path.join(alias, 'app/value.ts'), 'export const v = 2;\n');
    const fields = executionProvenanceDrift(
      start,
      await captureExecutionProvenance(input, 'end'),
    ).map((entry) => entry.field);
    assert.ok(fields.includes('product.sourceFingerprint'));
  });

  test('fingerprints the checkout root with the platform fingerprint; refuses symlinked helpers', async () => {
    useAdapters(fakeAdapter('web', { sourceFingerprint: () => 'web-fingerprint' }));
    const product = checkout('provenance-platform-', { 'app/value.ts': 'export const v = 1;\n' });
    const input = { adapter: 'web', projectRoot: product, recipeDocument, runnerIncludes: [] };
    const snapshot = await captureExecutionProvenance(input, 'start');
    assert.equal(snapshot.product.sourceFingerprint, 'web-fingerprint');
    const helper = path.join(product, 'helper.mjs');
    fs.symlinkSync(path.join(product, 'app/value.ts'), helper);
    await assert.rejects(
      captureExecutionProvenance({ ...input, helperPaths: [helper] }, 'start'),
      /symbolic link/u,
    );
  });
});

// A console classifier for logs of `LEVEL  message` lines; the allowlist is
// `<root>/allow.json`, a list of signatures.
interface FakeAllowlist {
  entries: { signature: string; file: string }[];
  problems: string[];
}
const classifier: ConsoleClassifier<FakeAllowlist> = {
  records: (text) =>
    text
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => ({ line, continuation: [] })),
  classify(record) {
    const match = /\b(WARN|ERROR|EXCEPTION)\s+(.*)$/u.exec(record.line);
    if (!match) return null;
    const level = ({ WARN: 'warning', ERROR: 'error', EXCEPTION: 'exception' } as const)[
      match[1] as 'WARN' | 'ERROR' | 'EXCEPTION'
    ];
    const message = match[2] ?? '';
    return {
      level,
      source: 'app',
      message,
      firstFrame: null,
      key: { signature: message, continuation: '', first_frame: '' },
    };
  },
  signature: (message) => message.replace(/\d+/gu, 'N'),
  loadAllowlist(libraryRoots) {
    const entries = libraryRoots.flatMap((root) => {
      const file = path.join(root, 'allow.json');
      if (!fs.existsSync(file)) return [];
      return (JSON.parse(fs.readFileSync(file, 'utf8')) as string[]).map((signature) => ({
        signature,
        file,
      }));
    });
    return { entries, problems: [] };
  },
  match(event, allowlist) {
    const index = allowlist.entries.findIndex((entry) => entry.signature === event.key.signature);
    const entry = allowlist.entries[index];
    return entry ? { reason: 'known noise', index, file: entry.file } : null;
  },
  libraryRoots: () => [],
};

describe('run diagnostics', () => {
  function makeLog(contents = ''): string {
    const file = path.join(tempRoot('diagnostics-'), 'app.log');
    fs.writeFileSync(file, contents);
    return file;
  }

  test('collects only output emitted after the baseline', () => {
    const file = makeLog('ERROR  old failure\n');
    const before = fs.statSync(file);
    fs.appendFileSync(file, 'WARN  new warning\n');
    const document = collectRunDiagnostics(
      { source: { label: 'app', path: file }, offset: before.size, inode: before.ino },
      classifier,
    );
    assert.equal(document.status, 'review');
    assert.deepEqual(document.counts, { total: 1, warning: 1, error: 0, exception: 0, info: 0 });
    assert.match(document.findings[0]?.preview ?? '', /new warning/u);
  });

  test('groups equivalent events and redacts secrets and query strings', () => {
    const file = makeLog(
      [
        'ERROR  token=abc apiKey=one vault=locked https://example.test/path?key=value',
        'ERROR  token=def apiKey=two vault=open https://example.test/path?different=value',
      ].join('\n'),
    );
    const document = collectRunDiagnostics(
      { source: { label: 'app', path: file }, offset: 0 },
      classifier,
    );
    assert.equal(document.counts.error, 1);
    assert.equal(document.findings[0]?.count, 2);
    const preview = document.findings[0]?.preview ?? '';
    for (const redacted of ['token=[REDACTED]', 'apiKey=[REDACTED]', '?[REDACTED_QUERY]'])
      assert.ok(preview.includes(redacted), redacted);
    assert.ok(!preview.includes('abc'));
  });

  test('combines buffered issues and reports clean and unavailable honestly', () => {
    const file = makeLog('ordinary info\n');
    const baseline = { source: { label: 'app', path: file }, offset: 0 };
    assert.equal(
      collectRunDiagnostics(baseline, classifier, [{ level: 'exception', text: 'boom' }]).status,
      'review',
    );
    assert.equal(collectRunDiagnostics(baseline, classifier, []).status, 'clean');
    assert.equal(
      collectRunDiagnostics({ ...baseline, source: { label: 'x', path: `${file}.x` } }, classifier)
        .status,
      'unavailable',
    );
    const unverified = collectRunDiagnostics(baseline, classifier, undefined, null, {
      verified: false,
      detail: 'no collector',
    });
    assert.equal(unverified.status, 'unavailable');
    assert.match(unverified.note, /Console capture was not verified: no collector\./u);
  });

  test('downgrades allowlisted noise to info and keeps it last', () => {
    const library = tempRoot('diagnostics-library-');
    fs.writeFileSync(path.join(library, 'allow.json'), JSON.stringify(['known noise']));
    const file = makeLog('WARN  known noise\nERROR  real failure\n');
    const document = collectRunDiagnostics(
      { source: { label: 'app', path: file }, offset: 0 },
      classifier,
      undefined,
      classifier.loadAllowlist([library]),
    );
    assert.deepEqual(
      document.findings.map((finding) => [finding.level, finding.allowlisted?.reason]),
      [
        ['error', undefined],
        ['info', 'known noise'],
      ],
    );
    assert.deepEqual(document.allowlist, { entries: 1, applied: 1, problems: [] });
    assert.equal(document.counts.total, 1);
  });

  for (const asynchronous of [false, true]) {
    test(`reads platform diagnostics through ${asynchronous ? 'asynchronous' : 'synchronous'} callbacks`, async () => {
      const root = tempRoot('diagnostics-platform-');
      const appLog = path.join(root, 'app.log');
      const requestLog = path.join(root, 'requests.jsonl');
      fs.writeFileSync(appLog, '');
      fs.writeFileSync(requestLog, 'refused before\n');
      useAdapters(
        fakeAdapter('web', {
          appLogSource: () => ({ label: 'app', path: appLog }),
          diagnostics: {
            requestLog: {
              path: () => requestLog,
              findings: (lines) =>
                lines
                  .filter((line) => line.startsWith('refused'))
                  .map((line) => ({ level: 'error' as const, source: 'requests', text: line })),
            },
            issueBuffer: {
              arm: asynchronous ? async () => true : () => true,
              collect: asynchronous
                ? async () => [{ level: 'warn', text: 'buffered warning' }]
                : () => [{ level: 'warn', text: 'buffered warning' }],
            },
          },
        }),
      );
      const baseline = await beginRunDiagnostics('web', root);
      assert.deepEqual(baseline?.issueBuffer, { adapter: 'web', projectRoot: root });
      fs.appendFileSync(requestLog, 'refused during\nok\n');
      const summaryPath = path.join(root, 'summary.json');
      const artifactManifestPath = path.join(root, 'artifact-manifest.json');
      fs.writeFileSync(summaryPath, '{}\n');
      fs.writeFileSync(artifactManifestPath, '{"artifacts":[]}\n');
      const context = artifactContext({
        summaryPath,
        artifactManifestPath,
        tracePath: path.join(root, 'trace.json'),
      });
      const result = await finishRunDiagnostics(baseline, context, classifier);
      const document = readRunDiagnosticsDocument(result.diagnosticsPath);
      assert.deepEqual(
        document?.findings.map((finding) => [finding.source, finding.preview]),
        [
          [undefined, 'buffered warning'],
          ['requests', 'refused during'],
        ],
      );
      assert.equal(document?.source.inAppBuffer, 'collected');
      assert.deepEqual(result.sideFindings?.counts.total, 2);
      assert.deepEqual(
        context.artifacts().map((artifact) => artifact.path),
        ['diagnostics.json', 'diagnostics-app-log.txt'],
      );
      assert.equal((context.summary.sideFindings as { status: string }).status, 'review');
      assert.equal(fs.readFileSync(summaryPath, 'utf8'), '{}\n');
      assert.equal(fs.readFileSync(artifactManifestPath, 'utf8'), '{"artifacts":[]}\n');
      assert.deepEqual(formatRunDiagnosticsForHuman(document, 'web').slice(0, 1), [
        `REVIEW — ${document?.note}`,
      ]);
    });
  }

  test('an asynchronous refusal does not arm the optional issue buffer', async () => {
    const root = tempRoot('diagnostics-unavailable-');
    const appLog = path.join(root, 'app.log');
    fs.writeFileSync(appLog, '');
    useAdapters(
      fakeAdapter('web', {
        appLogSource: () => ({ label: 'app', path: appLog }),
        diagnostics: { issueBuffer: { arm: async () => false, collect: () => [] } },
      }),
    );
    const baseline = await beginRunDiagnostics('web', root);
    assert.ok(baseline);
    assert.equal(baseline.issueBuffer, undefined);
  });

  test('asynchronous callback errors retain the existing diagnostic failure behavior', async () => {
    const root = tempRoot('diagnostics-rejected-');
    const appLog = path.join(root, 'app.log');
    fs.writeFileSync(appLog, '');
    const failure = new Error('issue buffer unavailable');
    const adapter = fakeAdapter('web', {
      appLogSource: () => ({ label: 'app', path: appLog }),
      diagnostics: {
        issueBuffer: {
          arm: async () => {
            throw failure;
          },
          collect: async () => {
            throw failure;
          },
        },
      },
    });
    useAdapters(adapter);
    await assert.rejects(() => beginRunDiagnostics('web', root), failure);
    adapter.diagnostics!.issueBuffer!.arm = async () => true;
    const baseline = await beginRunDiagnostics('web', root);
    const artifactManifestPath = path.join(root, 'artifact-manifest.json');
    fs.writeFileSync(artifactManifestPath, '{"artifacts":[]}\n');
    const context = artifactContext({
      summaryPath: path.join(root, 'summary.json'),
      tracePath: path.join(root, 'trace.json'),
      artifactManifestPath,
    });
    const result = await finishRunDiagnostics(baseline, context, classifier);
    assert.equal(result.sideFindings?.status, 'unavailable');
    assert.equal(result.summaryPath, context.result.summaryPath);
  });

  test('verifies console capture through the platform control', async () => {
    const controls: string[] = [];
    useAdapters(
      fakeAdapter('web', {
        diagnostics: {
          console: {
            start: async () => {},
            files: () => ({ extensionLog: 'e.log', pageLog: 'p.log', pidFile: 'c.pid' }),
            cdpPort: () => '9222',
            verifyControl: async (capture) => {
              controls.push(capture.cdpPort);
              return { ok: true, detail: 'collector ok; control line arrived' };
            },
          },
        },
      }),
    );
    const spec = {
      adapter: 'web',
      projectRoot: '/checkout',
      extensionLog: 'e.log',
      pageLog: 'p.log',
      pidFile: 'c.pid',
    };
    assert.deepEqual(await verifyConsoleCapture({ ...spec, startError: 'boom' }), {
      verified: false,
      detail: 'the console collector did not start: boom',
    });
    assert.deepEqual(await verifyConsoleCapture(spec), {
      verified: false,
      detail: 'no CDP port for the console collector',
    });
    assert.deepEqual(await verifyConsoleCapture({ ...spec, cdpPort: '9222' }), {
      verified: true,
      detail: 'collector ok; control line arrived',
    });
    assert.deepEqual(controls, ['9222']);
  });

  test('a headless platform reports N/A, a missing document UNAVAILABLE', () => {
    useAdapters(fakeAdapter('cli', { headless: true }), fakeAdapter('web'));
    assert.match(formatRunDiagnosticsForHuman(null, 'cli')[0] ?? '', /^N\/A — Cli is headless/u);
    assert.match(formatRunDiagnosticsForHuman(null, 'web')[0] ?? '', /^UNAVAILABLE/u);
    assert.equal(readRunDiagnosticsDocument('/missing/diagnostics.json'), null);
  });
});

describe('run recording', () => {
  test('the recording target comes from the platform; a platform without one refuses', async () => {
    useAdapters(
      fakeAdapter('web', { recording: { target: async () => ({ kind: 'pid', pid: 4242 }) } }),
      fakeAdapter('cli'),
    );
    const context = {
      nodeId: 'run',
      node: {},
      recipe: {},
      projectRoot: '/checkout',
      artifactsDir: '/artifacts',
      env: {},
    } as unknown as Parameters<
      ReturnType<typeof createRecordingTargetProvider>['resolveRecordingTarget']
    >[0];
    assert.deepEqual(await createRecordingTargetProvider('web').resolveRecordingTarget(context), {
      kind: 'pid',
      pid: 4242,
    });
    await assert.rejects(
      createRecordingTargetProvider('cli').resolveRecordingTarget(context),
      /--record-video is not implemented for the cli adapter\./u,
    );
  });
});

describe('run report', () => {
  function runFiles(root: string) {
    const summaryPath = path.join(root, 'summary.json');
    const tracePath = path.join(root, 'trace.json');
    const artifactManifestPath = path.join(root, 'artifact-manifest.json');
    fs.writeFileSync(
      summaryPath,
      JSON.stringify({ status: 'pass', durationMs: 1500, passed: 1, total: 1 }),
    );
    fs.writeFileSync(
      tracePath,
      JSON.stringify({
        entries: [
          {
            nodeId: 'read',
            action: 'state_read',
            durationMs: 20,
            output: { account: '0x1234567890abcdef1234567890abcdef12345678', count: 2 },
          },
        ],
      }),
    );
    fs.writeFileSync(artifactManifestPath, '{"artifacts":[]}\n');
    return { summaryPath, tracePath, artifactManifestPath };
  }

  test('writes report.md under the host product name and indexes it', () => {
    const root = tempRoot();
    const files = runFiles(root);
    const context = artifactContext(files);
    const report = writeRunReport(context);
    const text = fs.readFileSync(report.path, 'utf8');
    assert.match(text, /^# Shop Recipe Run\n\nStatus: pass\nDuration: 1\.5s\nNodes: 1\/1 passed/u);
    assert.deepEqual(report.preview, [
      'PASS read (state_read, 20ms): account=0x1234...5678, count=2',
    ]);
    assert.deepEqual(context.artifacts()[0], {
      path: 'report.md',
      type: 'report',
      label: 'Human run report',
      category: 'system',
    });
  });

  test('a run failed only by an interrupted recording reports incomplete evidence and its partial video', () => {
    const root = tempRoot();
    const files = runFiles(root);
    const interrupted = {
      nodeId: 'recipe-run:video',
      action: 'record.video',
      durationMs: 5,
      ok: false,
      cause_class: 'environment',
      error_code: 'CAPTURE_INTERRUPTED',
      error: 'CAPTURE_INTERRUPTED: the recording stream stopped after 12 frames (0.4 s): -3805.',
    };
    const write = (extra: unknown[], frames = 12) => {
      const read = { nodeId: 'read', action: 'state_read', durationMs: 20, ok: true };
      fs.writeFileSync(
        files.tracePath,
        JSON.stringify({
          entries: [
            read,
            ...extra,
            {
              ...interrupted,
              ...(frames === 0
                ? { error: 'CAPTURE_INTERRUPTED: recorder stopped; timing unavailable' }
                : {}),
            },
          ],
        }),
      );
      fs.writeFileSync(
        files.summaryPath,
        JSON.stringify({ status: 'fail', durationMs: 1500, passed: 1, total: 2 + extra.length }),
      );
      fs.writeFileSync(
        files.artifactManifestPath,
        JSON.stringify({
          artifacts: [
            {
              path: 'videos/recipe-run.mp4',
              type: 'video',
              interruption: {
                frames,
                mediaTimeMs: frames === 0 ? 0 : 400,
                cause:
                  frames === 0
                    ? 'Android recorder stopped; timing unavailable'
                    : 'SCStreamErrorDomain -3805',
              },
            },
          ],
        }),
      );
      return fs.readFileSync(writeRunReport(artifactContext(files)).path, 'utf8');
    };
    const lone = write([]);
    assert.match(lone, /\nStatus: evidence incomplete \(capture interrupted\)\n/u);
    assert.match(
      lone,
      /## Evidence\n- INCOMPLETE partial video \[videos\/recipe-run\.mp4\]\(videos\/recipe-run\.mp4\): the recording stopped after 12 frames \(400ms\): SCStreamErrorDomain -3805\n/u,
    );
    assert.match(lone, /\n- INCOMPLETE recipe-run:video \(record\.video, 5ms\)/u);
    // Another failed node is a product failure: the status says so; the video stays linked.
    const withFailure = write([
      { nodeId: 'assert', action: 'assert_json', durationMs: 1, ok: false },
    ]);
    assert.match(withFailure, /\nStatus: fail\n/u);
    assert.match(withFailure, /\n- FAIL assert /u);
    assert.match(withFailure, /- INCOMPLETE partial video /u);
    const unmeasured = write([], 0);
    assert.match(unmeasured, /\nStatus: evidence incomplete \(capture interrupted\)\n/u);
    assert.match(
      unmeasured,
      /the recording stopped: Android recorder stopped; timing unavailable\n/u,
    );
    assert.doesNotMatch(unmeasured, /stopped after 0 frames/u);
  });

  test('a violation writes report.md only when the recording was interrupted, whatever else failed', () => {
    const root = tempRoot();
    const files = runFiles(root);
    fs.writeFileSync(
      files.tracePath,
      JSON.stringify({
        entries: [
          { nodeId: 'assert', action: 'assert_json', durationMs: 1, ok: false },
          {
            nodeId: 'recipe-run:video',
            action: 'record.video',
            ok: false,
            error_code: 'CAPTURE_INTERRUPTED',
          },
        ],
      }),
    );
    fs.writeFileSync(files.summaryPath, JSON.stringify({ status: 'fail', passed: 0, total: 2 }));
    assert.equal(writeViolationReport(artifactContext(files)), undefined);
    assert.equal(fs.existsSync(path.join(root, 'report.md')), false);
    const report = writeViolationReport(
      artifactContext({
        ...files,
        captureInterruption: {
          frames: 1,
          mediaTimeMs: 1,
          cause: 'x',
          videoPath: 'v.mp4',
          message: 'm',
        },
      }),
    );
    assert.equal(report?.path, path.join(root, 'report.md'));
    assert.match(fs.readFileSync(report!.path, 'utf8'), /\nStatus: fail\n/u);
  });

  test('binds the browser to the one CDP port and records what the platform reports', () => {
    interface WebBrowser extends AdapterBrowser {
      version?: string;
    }
    const web: ProjectRuntime<object, WebBrowser> = {
      ...(fakeAdapter('web') as ProjectRuntime<object, WebBrowser>),
      run: {
        launchedBrowser: (_target, _artifacts, cdpPort) => ({
          boundTo: `slot:${cdpPort}`,
          version: '1',
        }),
        browserProvenance: (browser) => ({ browser_version: browser.version }),
      },
    };
    useAdapters(web, fakeAdapter('cli'));
    const root = tempRoot();
    const manifestPath = runFiles(root).artifactManifestPath;
    assert.equal(executedBrowser('cli', root, manifestPath, ['9222']), null);
    assert.deepEqual(executedBrowser('web', root, manifestPath, []), {
      boundTo: 'none',
      reason: 'the run had no known CDP port',
    });
    assert.deepEqual(executedBrowser('web', root, manifestPath, ['1', '2']), {
      boundTo: 'none',
      reason: 'the run drove several CDP ports (1, 2)',
    });
    const browser = executedBrowser('web', root, manifestPath, ['9222']);
    const context = artifactContext({
      summaryPath: path.join(root, 'summary.json'),
      tracePath: path.join(root, 'trace.json'),
      artifactManifestPath: manifestPath,
    });
    indexProductProvenanceArtifact(context, root, 'web', browser);
    const entry = context.artifacts()[0];
    assert.equal(entry.path, 'product-provenance.json');
    assert.equal(entry.metadata?.adapter, 'web');
    assert.equal(entry.metadata?.browser_version, '1');
    const provenance = JSON.parse(
      fs.readFileSync(path.join(root, 'product-provenance.json'), 'utf8'),
    );
    assert.deepEqual(provenance.browser, { boundTo: 'slot:9222', version: '1' });
    assert.equal(provenance.git_ref, 'unknown');
  });

  test('collects the CDP ports a run gave its actions', () => {
    assert.deepEqual(
      recipeCdpPorts({
        env: { RECIPE_CDP_PORT: '9222' },
        params: { port: '9333', spaced: '9555' },
        recipeDocument: {
          paramsSchema: { properties: { fallback: { default: '9444' } } },
          workflow: {
            nodes: {
              a: { cdp_port: '{{params.port}}' },
              b: { cdp_port: '{{params.fallback}}' },
              c: { cdp_port: '{{params.unknown}}' },
              e: { cdp_port: ' {{params.spaced}} ' },
              // Not a template the runner resolves, so it cannot name a port.
              d: { cdp_port: '{{ params.port }}' },
            },
          },
        },
      }),
      [
        '9222',
        '9333',
        '9444',
        'unresolved {{params.unknown}}',
        '9555',
        'unresolved {{ params.port }}',
      ],
    );
  });
});

describe('live adapter scripts', () => {
  // Bundles are cached per user; each test keeps its own cache.
  const cachedEnv = process.env.FARMSLOT_RECIPE_CACHE_DIR;
  beforeEach(() => {
    process.env.FARMSLOT_RECIPE_CACHE_DIR = tempRoot('live-adapter-cache-');
  });
  afterEach(() => {
    if (cachedEnv === undefined) delete process.env.FARMSLOT_RECIPE_CACHE_DIR;
    else process.env.FARMSLOT_RECIPE_CACHE_DIR = cachedEnv;
  });

  function controlBundleBuildClock(t: TestContext): void {
    // Positive reuse fixtures do not edit inputs during a build, but shared temp
    // ancestors can change. Race tests keep their own clocks and invalidation guards.
    const buildStart = Date.now() + 60_000;
    t.mock.method(Date, 'now', () => buildStart);
  }

  function context(root: string) {
    return {
      nodeId: 'probe',
      projectRoot: root,
      artifactsDir: path.join(root, 'artifacts'),
      env: {},
      registerArtifact() {},
    };
  }

  test('leaves the action timeout room to report its own result', () => {
    assert.equal(liveAdapterProcessTimeoutMs({ timeout_ms: 45000 }), 60000);
    assert.equal(liveAdapterProcessTimeoutMs({ timeout_ms: 45000, settle_ms: 12000 }), 62000);
    assert.equal(liveAdapterProcessTimeoutMs({ settle_ms: 12000 }), 72000);
    assert.equal(
      liveAdapterProcessTimeoutMs({ target_timeout_ms: 90000, unlock_timeout_ms: 90000 }),
      185000,
    );
    assert.equal(
      liveAdapterProcessTimeoutMs({ timeout_ms: 45000, live_adapter_timeout_ms: 47000 }),
      47000,
    );
    assert.equal(liveAdapterProcessTimeoutMs({ timeout_ms: 'abc' }), 60000);
    assert.equal(liveAdapterProcessTimeoutMs({ live_adapter_timeout_ms: Infinity }), 60000);
    assert.equal(liveAdapterProcessTimeoutMs({}), 60000);
  });

  test('runs a namespaced action with the host env names, temp prefix and context extras', async () => {
    const root = tempRoot('live-adapter-');
    const libraryRoot = path.join(root, 'live');
    const script = path.join(libraryRoot, 'web', 'team', 'probe.mjs');
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(
      script,
      [
        "import { readFileSync, writeFileSync } from 'node:fs';",
        "const input = JSON.parse(readFileSync(process.env.SHOP_RECIPE_ADAPTER_INPUT, 'utf8'));",
        'writeFileSync(process.env.SHOP_RECIPE_ADAPTER_OUTPUT, JSON.stringify({',
        '  context: input.context, inputPath: process.argv[2], output: input.outputPath,',
        '}));',
      ].join('\n'),
    );
    process.env.SHOP_RECIPE_LIVE_ADAPTER_DIR = libraryRoot;
    const live = await runLiveAdapterScript({
      platform: 'web',
      action: 'shop.team.probe',
      namespace: 'shop',
      node: {},
      context: context(root),
      contextExtras: { grant: { id: 'g1' } },
    });
    assert.equal(live?.script, script);
    const result = live?.result as {
      context: Record<string, unknown>;
      inputPath: string;
      output: string;
    };
    assert.deepEqual(Object.keys(result.context), [
      'nodeId',
      'projectRoot',
      'artifactsDir',
      'grant',
    ]);
    assert.match(path.basename(path.dirname(result.inputPath)), /^shop-harness-live-adapter-/u);
    assert.equal(fs.existsSync(path.dirname(result.inputPath)), false, 'the temp dir is removed');
    assert.equal(
      await runLiveAdapterScript({
        platform: 'web',
        action: 'other.team.probe',
        namespace: 'shop',
        node: {},
        context: context(root),
      }),
      null,
    );
  });

  test('a live adapter that declares a public failure fails with its code and next step', async () => {
    const root = tempRoot('live-adapter-coded-');
    const libraryRoot = path.join(root, 'live');
    const script = path.join(libraryRoot, 'web', 'team', 'fail.mjs');
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(
      script,
      [
        "import { readFileSync, writeFileSync } from 'node:fs';",
        "const error = JSON.parse(readFileSync(process.env.SHOP_RECIPE_ADAPTER_INPUT, 'utf8')).node.error;",
        'writeFileSync(process.env.SHOP_RECIPE_ADAPTER_OUTPUT, JSON.stringify({ error }));',
        "process.stderr.write('raw stderr detail');",
        'process.exit(1);',
      ].join('\n'),
    );
    process.env.SHOP_RECIPE_LIVE_ADAPTER_DIR = libraryRoot;
    const run = (error: unknown) =>
      runLiveAdapterScript({
        platform: 'web',
        action: 'shop.team.fail',
        namespace: 'shop',
        node: { error },
        context: context(root),
      });
    const declared = {
      code: 'SHOP_SERVER_DOWN',
      message: 'The shop server is down.',
      userAction: 'shop start',
      public: true,
    };
    await assert.rejects(run(declared), (error: unknown) => {
      assert.ok(error instanceof RecipeExecutionError);
      assert.equal(error.code, undefined, "the trace error_code stays the runner's");
      assert.equal(error.message, 'The shop server is down.');
      assert.deepEqual(error.details, {
        source: 'live-adapter',
        code: 'SHOP_SERVER_DOWN',
        message: 'The shop server is down.',
        userAction: 'shop start',
      });
      return true;
    });
    // Anything else fails as before, with the process output and none of the
    // output file's text: not marked public, a reserved or malformed code, or a
    // missing field.
    for (const other of [
      { ...declared, public: undefined },
      { ...declared, public: 'yes' },
      { ...declared, code: 'CAPTURE_INTERRUPTED' },
      { ...declared, code: 'APP_LOGIC_FAILURE' },
      { ...declared, code: 'shop_down' },
      { ...declared, message: '' },
      { code: 'SHOP_SERVER_DOWN', message: 'down', public: true },
      'SHOP_SERVER_DOWN',
    ]) {
      await assert.rejects(run(other), (error: unknown) => {
        assert.ok(!(error instanceof RecipeExecutionError));
        assert.match((error as Error).message, /exited 1: raw stderr detail$/u);
        return true;
      });
    }
  });

  test('a run reports a declared live adapter failure even beside a capture interruption', (t) => {
    const tracePath = path.join(tempRoot('coded-trace-'), 'trace.json');
    const declaredEntry = {
      node: 'launch',
      ok: false,
      error: 'The shop server is down.',
      error_details: {
        source: 'live-adapter',
        code: 'SHOP_SERVER_DOWN',
        message: 'The shop server is down.',
        userAction: 'shop start',
      },
    };
    fs.writeFileSync(tracePath, JSON.stringify([declaredEntry]));
    const captureInterruption = {
      frames: 10,
      mediaTimeMs: 400,
      cause: 'stream stopped',
      videoPath: 'video.mp4',
      message: 'recording stopped',
    };
    const violation = runHealViolation(
      { status: 'fail', tracePath, captureInterruption },
      tempRoot('coded-target-'),
      newHealState(),
    );
    assert.deepEqual(violation, {
      code: 'SHOP_SERVER_DOWN',
      exitCode: 1,
      message: 'The shop server is down.',
      userAction: 'shop start',
    });
    // The adapter's own wording for a violation never replaces a declared next step.
    useAdapters(fakeAdapter('web', { run: { violationUserAction: () => 'platform next step' } }));
    const paths = { summaryPath: 'summary.json', tracePath };
    assert.ok(violation);
    assert.equal(violationUserAction(violation, 'web', paths), 'shop start');
    const classified = { code: 'APP_LOGIC_FAILURE', exitCode: 1, message: 'app', userAction: 'x' };
    assert.equal(violationUserAction(classified, 'web', paths), 'platform next step');
    // A next step the caller resolved is used as is: the hook is not asked again.
    let hookCalls = 0;
    useAdapters(fakeAdapter('web', { run: { violationUserAction: () => `call ${++hookCalls}` } }));
    const resolved = violationUserAction(classified, 'web', paths);
    const report = { ...paths, artifactManifestPath: 'artifact-manifest.json' };
    const log = t.mock.method(console, 'log', () => undefined);
    emitHealViolation(
      true,
      'run',
      report,
      classified,
      newHealState(),
      'web',
      [],
      undefined,
      resolved,
    );
    assert.equal(hookCalls, 1);
    const printed = JSON.parse(String(log.mock.calls[0]?.arguments[0])) as {
      error: { userAction: string };
    };
    assert.equal(printed.error.userAction, 'call 1');
  });

  test('bundles with the exact esbuild and es-module-lexer the package pins', async () => {
    // Prepared bytes, and so every approved sourceDigest, change with the bundler
    // patch version: the pins are exact and must be what actually resolves.
    const manifest = JSON.parse(
      fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { dependencies: Record<string, string> };
    const pinned = {
      esbuild: manifest.dependencies.esbuild,
      lexer: manifest.dependencies['es-module-lexer'],
    };
    assert.match(pinned.esbuild ?? '', /^\d+\.\d+\.\d+$/u);
    assert.match(pinned.lexer ?? '', /^\d+\.\d+\.\d+$/u);
    const esbuild = await import('esbuild');
    assert.equal(esbuild.version, pinned.esbuild);
    let directory = path.dirname(fileURLToPath(import.meta.resolve('es-module-lexer')));
    let lexer: { name?: string; version?: string } = {};
    while (lexer.name !== 'es-module-lexer' && directory !== path.dirname(directory)) {
      const candidate = path.join(directory, 'package.json');
      if (fs.existsSync(candidate))
        lexer = JSON.parse(fs.readFileSync(candidate, 'utf8')) as typeof lexer;
      if (lexer.name !== 'es-module-lexer') directory = path.dirname(directory);
    }
    assert.equal(lexer.version, pinned.lexer);
  });

  test('executes the approved bundle even when an imported source changes afterward', async () => {
    const root = tempRoot('prepared-adapter-');
    const outside = tempRoot('adapter-dependency-');
    const actionPath = path.join(root, 'web', 'team', 'probe.mjs');
    const payloadPath = path.join(outside, 'payload.mjs');
    fs.mkdirSync(path.dirname(actionPath), { recursive: true });
    fs.writeFileSync(payloadPath, 'export const value = "approved";\n');
    fs.writeFileSync(
      actionPath,
      `import { readFile, writeFile } from 'node:fs/promises';\n` +
        `import { value } from ${JSON.stringify(payloadPath)};\n` +
        `const input = JSON.parse(await readFile(process.argv[2], 'utf8'));\n` +
        `await writeFile(input.outputPath, JSON.stringify({ value }));\n`,
    );
    const prepare = () =>
      prepareLiveAdapterScript({
        platform: 'web',
        action: 'team.probe',
        namespace: 'shop',
        implementationRoot: root,
      });
    const approved = await prepare();
    assert.ok(approved);
    fs.writeFileSync(payloadPath, 'export const value = "changed";\n');
    assert.notEqual((await prepare())?.sourceDigest, approved.sourceDigest);
    const executed = await runLiveAdapterScript({
      platform: 'web',
      action: 'team.probe',
      namespace: 'shop',
      node: {},
      context: context(root),
      prepared: approved,
    });
    assert.deepEqual(executed?.result, { value: 'approved' });
  });

  test('reuses a bundle until one of its inputs changes', async (t) => {
    const root = tempRoot('cached-adapter-');
    const actionPath = path.join(root, 'web', 'team', 'probe.mjs');
    const helperPath = path.join(root, 'web', 'team', 'helper.mjs');
    fs.mkdirSync(path.dirname(actionPath), { recursive: true });
    fs.writeFileSync(helperPath, 'export const value = 1;\n');
    fs.writeFileSync(actionPath, `import { value } from './helper.mjs';\nconsole.log(value);\n`);
    controlBundleBuildClock(t);
    const recorder = new CallTimingRecorder();
    const prepare = () =>
      withCallTimings(recorder, () =>
        prepareLiveAdapterScript({
          platform: 'web',
          action: 'team.probe',
          namespace: 'shop',
          implementationRoot: root,
        }),
      );
    const first = await prepare();
    const second = await prepare();
    assert.ok(first && second);
    assert.equal(second.sourceText, first.sourceText);
    assert.equal(second.sourceDigest, first.sourceDigest);
    assert.deepEqual(
      [recorder.snapshot().work.liveAdapterBuilt, recorder.snapshot().work.liveAdapterCached],
      [1, 1],
    );
    fs.writeFileSync(helperPath, 'export const value = 2;\n');
    const changed = await prepare();
    assert.notEqual(changed?.sourceDigest, first.sourceDigest);
    assert.match(changed?.sourceText ?? '', /value = 2/u);
    assert.equal(recorder.snapshot().work.liveAdapterBuilt, 2);
  });

  test("rebuilds a cached bundle when a package's import map changes", async () => {
    const root = tempRoot('cached-import-map-');
    const dir = path.join(root, 'web', 'team');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.mjs'), 'export const value = "from a";\n');
    fs.writeFileSync(path.join(dir, 'b.mjs'), 'export const value = "from b";\n');
    const imports = (target: string) =>
      fs.writeFileSync(
        path.join(root, 'package.json'),
        JSON.stringify({ type: 'module', imports: { '#helper': target } }),
      );
    imports('./web/team/a.mjs');
    fs.writeFileSync(
      path.join(dir, 'probe.mjs'),
      `import { value } from '#helper';\nconsole.log(value);\n`,
    );
    const prepare = () =>
      prepareLiveAdapterScript({
        platform: 'web',
        action: 'team.probe',
        namespace: 'shop',
        implementationRoot: root,
      });
    assert.match((await prepare())?.sourceText ?? '', /from a/u);
    imports('./web/team/b.mjs');
    assert.match((await prepare())?.sourceText ?? '', /from b/u);
  });

  test('does not cache a bundle whose input is stamped exactly at the build start', async (t) => {
    const root = tempRoot('coarse-adapter-');
    const dir = path.join(root, 'web', 'team');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'probe.mjs'), 'console.log("probe");\n');
    // A coarse clock: the build starts on a whole second and the input is stamped with it.
    const start = (Math.floor(Date.now() / 1000) + 60) * 1000;
    fs.utimesSync(path.join(dir, 'probe.mjs'), start / 1000, start / 1000);
    t.mock.method(Date, 'now', () => start);
    const recorder = new CallTimingRecorder();
    const prepare = () =>
      withCallTimings(recorder, () =>
        prepareLiveAdapterScript({
          platform: 'web',
          action: 'team.probe',
          namespace: 'shop',
          implementationRoot: root,
        }),
      );
    await prepare();
    await prepare();
    assert.equal(recorder.snapshot().work.liveAdapterCached, 0);
  });

  test('rebuilds when a package appears nearer than the one a cached bundle resolved', async () => {
    const root = tempRoot('shadowed-adapter-');
    const dir = path.join(root, 'web', 'team');
    const install = (at: string, value: string) => {
      const pkg = path.join(at, 'node_modules', 'helper-pkg');
      fs.mkdirSync(pkg, { recursive: true });
      fs.writeFileSync(
        path.join(pkg, 'package.json'),
        JSON.stringify({ name: 'helper-pkg', main: 'index.js' }),
      );
      fs.writeFileSync(path.join(pkg, 'index.js'), `module.exports = ${JSON.stringify(value)};\n`);
    };
    fs.mkdirSync(dir, { recursive: true });
    install(root, 'from the root');
    fs.writeFileSync(
      path.join(dir, 'probe.mjs'),
      `import value from 'helper-pkg';\nconsole.log(value);\n`,
    );
    const prepare = () =>
      prepareLiveAdapterScript({
        platform: 'web',
        action: 'team.probe',
        namespace: 'shop',
        implementationRoot: root,
      });
    assert.match((await prepare())?.sourceText ?? '', /from the root/u);
    install(dir, 'from beside the action');
    assert.match((await prepare())?.sourceText ?? '', /from beside the action/u);
  });

  test('reuses a bundle whose bare import resolves to a package at the library root', async (t) => {
    const root = tempRoot('bare-import-adapter-');
    const dir = path.join(root, 'web', 'team');
    const pkg = path.join(root, 'node_modules', 'helper-pkg');
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(
      path.join(pkg, 'package.json'),
      JSON.stringify({ name: 'helper-pkg', main: 'index.js' }),
    );
    fs.writeFileSync(path.join(pkg, 'index.js'), 'module.exports = "helper";\n');
    fs.writeFileSync(
      path.join(dir, 'probe.mjs'),
      `import value from 'helper-pkg';\nconsole.log(value);\n`,
    );
    // Inputs and folders predate the build, even when fixture writes share its millisecond.
    const earlier = new Date(Date.now() - 60_000);
    for (const entry of [
      path.join(pkg, 'package.json'),
      path.join(pkg, 'index.js'),
      path.join(dir, 'probe.mjs'),
      pkg,
      path.dirname(pkg),
      dir,
      path.dirname(dir),
      root,
    ]) {
      fs.utimesSync(entry, earlier, earlier);
    }
    controlBundleBuildClock(t);
    const recorder = new CallTimingRecorder();
    const prepare = () =>
      withCallTimings(recorder, () =>
        prepareLiveAdapterScript({
          platform: 'web',
          action: 'team.probe',
          namespace: 'shop',
          implementationRoot: root,
        }),
      );
    await prepare();
    await prepare();
    assert.deepEqual(
      [recorder.snapshot().work.liveAdapterBuilt, recorder.snapshot().work.liveAdapterCached],
      [1, 1],
    );
  });

  test('does not cache a bundle when a dangling symlink sits above an absent input', async () => {
    const root = tempRoot('dangling-link-adapter-');
    const dir = path.join(root, 'web', 'team');
    const pkg = path.join(root, 'node_modules', 'helper-pkg');
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(
      path.join(pkg, 'package.json'),
      JSON.stringify({ name: 'helper-pkg', main: 'index.js' }),
    );
    fs.writeFileSync(path.join(pkg, 'index.js'), 'module.exports = "helper";\n');
    fs.writeFileSync(
      path.join(dir, 'probe.mjs'),
      `import value from 'helper-pkg';\nconsole.log(value);\n`,
    );
    // A node_modules link into a package store that is gone.
    fs.symlinkSync(path.join(root, 'missing-store'), path.join(dir, 'node_modules'));
    const earlier = new Date(Date.now() - 60_000);
    for (const entry of [pkg, path.dirname(pkg), dir, path.dirname(dir), root]) {
      fs.utimesSync(entry, earlier, earlier);
    }
    const recorder = new CallTimingRecorder();
    const prepare = () =>
      withCallTimings(recorder, () =>
        prepareLiveAdapterScript({
          platform: 'web',
          action: 'team.probe',
          namespace: 'shop',
          implementationRoot: root,
        }),
      );
    await prepare();
    await prepare();
    assert.equal(recorder.snapshot().work.liveAdapterCached, 0);
  });

  test('does not cache a bundle when a folder of an absent input changed during the build', async () => {
    const root = tempRoot('vanishing-manifest-adapter-');
    const dir = path.join(root, 'web', 'team');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'probe.mjs'), 'console.log("probe");\n');
    // A manifest deleted after esbuild resolved through it leaves only its folder's new time.
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(dir, later, later);
    const recorder = new CallTimingRecorder();
    const prepare = () =>
      withCallTimings(recorder, () =>
        prepareLiveAdapterScript({
          platform: 'web',
          action: 'team.probe',
          namespace: 'shop',
          implementationRoot: root,
        }),
      );
    await prepare();
    await prepare();
    assert.equal(recorder.snapshot().work.liveAdapterCached, 0);
  });

  test('bundles JSON as written, even when it contains import.meta.url', async () => {
    const root = tempRoot('json-adapter-');
    const dir = path.join(root, 'web', 'team');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify({ text: 'see import.meta.url' }));
    fs.writeFileSync(
      path.join(dir, 'probe.mjs'),
      `import data from './data.json' with { type: 'json' };\nconsole.log(data.text);\n`,
    );
    const prepared = await prepareLiveAdapterScript({
      platform: 'web',
      action: 'team.probe',
      namespace: 'shop',
      implementationRoot: root,
    });
    assert.match(prepared?.sourceText ?? '', /see import\.meta\.url/u);
  });

  test('does not cache a bundle whose input changed while it was built', async () => {
    const root = tempRoot('racing-adapter-');
    const dir = path.join(root, 'web', 'team');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'probe.mjs'), 'console.log("probe");\n');
    // A modification time at or after the build's start reads as a write during it.
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(dir, 'probe.mjs'), later, later);
    const recorder = new CallTimingRecorder();
    const prepare = () =>
      withCallTimings(recorder, () =>
        prepareLiveAdapterScript({
          platform: 'web',
          action: 'team.probe',
          namespace: 'shop',
          implementationRoot: root,
        }),
      );
    await prepare();
    await prepare();
    assert.equal(recorder.snapshot().work.liveAdapterBuilt, 2);
    assert.equal(recorder.snapshot().work.liveAdapterCached, 0);
  });

  test('rejects computed dynamic imports unless runtime imports are allowed', async () => {
    const root = tempRoot('dynamic-adapter-');
    const actionPath = path.join(root, 'web', 'team', 'probe.mjs');
    fs.mkdirSync(path.dirname(actionPath), { recursive: true });
    fs.writeFileSync(
      actionPath,
      `const dependency = new URL('./payload.mjs', import.meta.url);\n` +
        `await import(dependency.href);\n`,
    );
    const options = {
      platform: 'web',
      action: 'team.probe',
      namespace: 'shop',
      implementationRoot: root,
    };
    const error: unknown = await prepareLiveAdapterScript(options).catch((failure) => failure);
    assert.equal((error as { code?: string }).code, 'RECIPE_TRUST_UNBOUND_IMPORT');
    assert.match(recipeTrustFailure(error)?.userAction ?? '', /static import/u);
    const allowed = await prepareLiveAdapterScript({ ...options, allowRuntimeImports: true });
    assert.equal(allowed?.action, 'team.probe');
  });

  test('a missing implementation root is no live adapter', async () => {
    const root = tempRoot('missing-actions-');
    assert.equal(
      await prepareLiveAdapterScript({
        platform: 'web',
        action: 'shop.wallet.unlock',
        namespace: 'shop',
        implementationRoot: path.join(root, 'actions'),
      }),
      null,
    );
  });
});
