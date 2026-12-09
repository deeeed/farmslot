import { realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { recordRecipeAttemptSelection } from '@farmslot/agent-runtime/scripts/retained-recipe-attempt.cjs';
import {
  digestRecipeDocument,
  getRecipeActionManifestActionNames,
  isRecord,
  type RecipeActionManifestDocument,
  type RecipeClaimLedger,
} from '@farmslot/protocol';
import {
  type ActionHandler,
  applyTaskLocalInvocationTrust,
  createCaptureHelperVideoRecorder,
  createRecipeRunner,
  createStandardUiAdapters,
  loadRecipeLibraries,
  type RecipeLibrarySource,
  type RecipeVideoRecordingOptions,
  type RecordingTarget,
  type RecordingTargetProvider,
  resolveRecipeDependencies,
  resolveRecipeLibrarySources,
  resolveRecipeTrustInput,
  rootResolutionRef,
  type UiActionTransport,
  type VideoRecorder,
} from '@farmslot/recipe-runner';
import {
  parsePositiveInteger,
  resolveRecipeCliPath,
  validateRecipeCliInput,
} from '@farmslot/recipe-runner/cli/support';

import {
  type AgentDeviceUiTransport,
  createAgentDeviceUiTransport,
  NATIVE_UI_ACTIONS,
} from './agent-device-ui-transport.js';
import { CDP_PROFILE_ACTION, createCdpProfileSession } from './cdp-profile.js';
import { DEFAULT_EXPO_RECIPE_MANIFEST_PATH, DEFAULT_EXPO_RECIPE_PATH } from './constants.js';
import { readJsonFile } from './json.js';
import {
  createMetroRecipeBridgeUiTransport,
  resolveMetroRecipeBridgePort,
} from './metro-recipe-bridge-transport.js';
import {
  createPerformanceCaptureSession,
  PERFORMANCE_CAPTURE_ACTION,
  type PerformanceCaptureSession,
} from './performance-capture.js';
import { createRedactingCoreAdapters } from './redaction.js';
import { createIosSimulatorVideoRecorder } from './simctl-video-recorder.js';
import { ADAPTER_RN_PACKAGE_VERSIONS } from './version.js';
import { createAndroidVideoRecorder } from './video-recorder.js';

interface TaskAcceptanceTransport {
  requireHandoffAcceptanceCriteria(taskDir: string): Array<{ id: string; text: string }>;
  setDerivedClaims(taskDir: string, claims: RecipeClaimLedger): unknown;
}
const require = createRequire(import.meta.url);
const taskAcceptance =
  require('@farmslot/agent-runtime/scripts/acceptance-ledger.cjs') as TaskAcceptanceTransport;

export interface ExpoRecipeRunOptions {
  projectRoot?: string;
  manifestPath?: string;
  artifactsDir?: string;
  dryRun?: boolean;
  json?: boolean;
  recordVideo?: boolean | RecipeVideoRecordingOptions;
  /** Why a UI recipe runs without video (the runner requires one to turn it off). */
  recordingReason?: string;
  metroHost?: string;
  metroPort?: number;
  params?: Record<string, unknown>;
}

export async function validateExpoRecipeDocument(
  recipePath: string = DEFAULT_EXPO_RECIPE_PATH,
  options: ExpoRecipeRunOptions = {},
) {
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());
  const recipeAbsolutePath = resolveRecipeCliPath(recipePath, projectRoot);
  const librarySources = await resolveRecipeLibrarySources({ recipePath: recipeAbsolutePath });
  const platform = normalizeRecipeAdapter(process.env.PLATFORM);
  return validateRecipeCliInput({
    recipePath: recipeAbsolutePath,
    actionManifestPath: options.manifestPath ?? DEFAULT_EXPO_RECIPE_MANIFEST_PATH,
    ...(platform ? { adapter: platform } : {}),
    baseDir: projectRoot,
    artifactDir: options.artifactsDir,
    ...(librarySources.length ? { librarySources } : {}),
    ...(options.params ? { params: options.params } : {}),
    packageVersions: ADAPTER_RN_PACKAGE_VERSIONS,
  });
}

export async function runExpoRecipeDocument(
  recipePath: string = DEFAULT_EXPO_RECIPE_PATH,
  options: ExpoRecipeRunOptions = {},
) {
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());
  const manifestPath = resolveRecipeCliPath(
    options.manifestPath ?? DEFAULT_EXPO_RECIPE_MANIFEST_PATH,
    projectRoot,
  );
  const recipeAbsolutePath = resolveRecipeCliPath(recipePath, projectRoot);
  const artifactsDir = resolveRecipeCliPath(
    options.artifactsDir ?? defaultArtifactsDir(recipePath),
    projectRoot,
  );
  const configuredTaskDir = process.env.RECIPE_TASK_DIR || process.env.FARMSLOT_TASK_DIR;
  const taskDir = configuredTaskDir ? path.resolve(projectRoot, configuredTaskDir) : null;
  const claims = taskDir
    ? taskAcceptance.requireHandoffAcceptanceCriteria(taskDir).map(({ id, text }) => ({
        id,
        claim: text,
      }))
    : undefined;

  const manifest = (await readJsonFile(manifestPath)) as RecipeActionManifestDocument;
  const platform = normalizeRecipeAdapter(process.env.PLATFORM);
  const actions = getRecipeActionManifestActionNames(manifest);
  const trust = resolveRecipeTrustInput();
  const invocationTrust = trust.source?.trust ?? 'trusted';
  const librarySources: RecipeLibrarySource[] = applyTaskLocalInvocationTrust(
    await resolveRecipeLibrarySources({ recipePath: recipeAbsolutePath }),
    invocationTrust,
  );
  if (!options.dryRun && platform !== 'web') {
    await assertNativeRecipeContext(recipeAbsolutePath, librarySources, process.env);
  }
  const transport = createExpoUiTransport(options);
  const performance = actions.includes(PERFORMANCE_CAPTURE_ACTION)
    ? createPerformanceCaptureSession({ env: process.env, dryRun: options.dryRun === true })
    : undefined;
  const cdpProfile = actions.includes(CDP_PROFILE_ACTION)
    ? createCdpProfileSession({ env: process.env, dryRun: options.dryRun === true })
    : undefined;
  const adapters = withNodeEvents(
    [
      ...createRedactingCoreAdapters(actions, transport.runtimeCommandEnv),
      ...createStandardUiAdapters({ actions, transport }),
      ...(performance ? [performance.handler] : []),
      ...(cdpProfile ? [cdpProfile.handler] : []),
    ],
    performance,
  );

  const runner = createRecipeRunner({
    actionManifest: manifest,
    adapters,
    defaultSource: {
      kind: 'operator',
      trust: 'trusted',
      name: '@farmslot/adapter-rn',
    },
    hud: false,
    runner: {
      source: '@farmslot/adapter-rn',
      git_ref: 'package',
      name: '@farmslot/adapter-rn',
    },
    logger: console,
    recording: {
      targetProvider: createExpoRecordingTargetProvider(),
      videoRecorder: resolveExpoVideoRecorder(process.env),
    },
  });

  try {
    const result = await runner.run({
      recipePath: recipeAbsolutePath,
      artifactsDir,
      projectRoot,
      ...(librarySources.length ? { librarySources } : {}),
      packageVersions: ADAPTER_RN_PACKAGE_VERSIONS,
      ...(options.params ? { params: options.params } : {}),
      ...(platform ? { adapter: platform } : {}),
      env: {
        FARMSLOT_RECIPE_ARTIFACTS_DIR: artifactsDir,
        ...(transport.env ?? {}),
      },
      recordVideo: options.recordVideo,
      ...(options.recordingReason ? { recordingReason: options.recordingReason } : {}),
      ...trust,
      ...(claims ? { claims } : {}),
    });
    if (
      taskDir &&
      result.status === 'pass' &&
      recordRecipeAttemptSelection(taskDir, path.dirname(result.tracePath))
    ) {
      const realTask = await realpath(taskDir);
      const packageRoot = path.dirname(result.claimsPath);
      taskAcceptance.setDerivedClaims(taskDir, {
        ...result.claims,
        criteria: result.claims.criteria.map((claim) => ({
          ...claim,
          evidence: [
            ...new Set([
              result.tracePath,
              ...claim.evidence.map((file) => path.resolve(packageRoot, file)),
            ]),
          ].map((file) => path.relative(realTask, file).split(path.sep).join('/')),
        })),
      });
    }
    return result;
  } finally {
    if (cdpProfile) await closeUiTransportQuietly(cdpProfile, 'CDP profile');
    if (performance) await closeUiTransportQuietly(performance, 'Performance capture');
    await closeUiTransportQuietly(transport);
  }
}

// Performance windows attribute presses to nodes, so every action reports its
// node boundaries to the capture session.
function withNodeEvents(
  adapters: ActionHandler[],
  performance: PerformanceCaptureSession | undefined,
): ActionHandler[] {
  if (!performance) return adapters;
  return adapters.map((adapter) => ({
    ...adapter,
    async execute(node, context) {
      const target = [node.test_id, node.testID, node.selector, node.text, node.key].find(
        (value): value is string => typeof value === 'string' && value.length > 0,
      );
      const event = {
        nodeId: context.nodeId,
        action: adapter.action,
        ...(target ? { target } : {}),
      };
      performance.recordNodeEvent({ ...event, status: 'running' });
      try {
        const result = await adapter.execute(node, context);
        performance.recordNodeEvent({ ...event, status: 'passed' });
        return result;
      } catch (error) {
        performance.recordNodeEvent({ ...event, status: 'failed' });
        throw error;
      }
    },
  }));
}

async function assertNativeRecipeContext(
  recipePath: string,
  librarySources: RecipeLibrarySource[],
  env: Record<string, string | undefined>,
): Promise<void> {
  const root = await readJsonFile(recipePath);
  if (!isRecord(root)) return;
  const libraries = await loadRecipeLibraries(librarySources, {
    packageVersions: ADAPTER_RN_PACKAGE_VERSIONS,
  });
  const digest = digestRecipeDocument(root);
  const dependencies = resolveRecipeDependencies({
    rootRef: rootResolutionRef(digest),
    root,
    rootSource: { kind: 'operator', trust: 'trusted', path: recipePath, digest },
    recipes: libraries.recipes,
  });
  const documents = [root, ...[...dependencies.recipes.values()].map((entry) => entry.document)];
  if (!documents.some(recipeUsesNativeUi)) return;

  const platform = normalizeNativePlatform(env.PLATFORM);
  if (!platform) {
    throw new Error(
      'Native recipe actions require PLATFORM=ios or android from the assigned slot.',
    );
  }
  const device =
    platform === 'ios'
      ? (env.IOS_SIMULATOR ?? env.SIMULATOR)
      : (env.ADB_SERIAL ?? env.ANDROID_SERIAL ?? env.ANDROID_DEVICE);
  if (!device) {
    throw new Error(
      platform === 'ios'
        ? 'Native iOS recipe actions require IOS_SIMULATOR or SIMULATOR from the assigned slot.'
        : 'Native Android recipe actions require ADB_SERIAL from the assigned slot.',
    );
  }
  if (!env.FARMSLOT_RECIPE_APP_ID) {
    throw new Error('Native recipe actions require FARMSLOT_RECIPE_APP_ID for the target app.');
  }
}

function recipeUsesNativeUi(recipe: Record<string, unknown>): boolean {
  const workflow = isRecord(recipe.workflow) ? recipe.workflow : {};
  const nodes = isRecord(workflow.nodes) ? Object.values(workflow.nodes) : [];
  return nodes.some(
    (node) => isRecord(node) && typeof node.action === 'string' && isNativeUiAction(node.action),
  );
}

export async function closeUiTransportQuietly(
  transport: {
    close?(): Promise<unknown> | void;
  },
  label = 'Native recipe transport',
): Promise<void> {
  try {
    await transport.close?.();
  } catch (error) {
    // Cleanup must never convert a passing run to failure or mask the original run error.
    console.warn(
      `${label} cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function createExpoRecordingTargetProvider(): RecordingTargetProvider {
  return {
    async resolveRecordingTarget() {
      return resolveExpoRecordingTarget(process.env);
    },
  };
}

export function resolveExpoRecordingTarget(
  env: Record<string, string | undefined>,
): RecordingTarget {
  if (env.FARMSLOT_RECORD_PID)
    return { kind: 'pid', pid: parsePositiveInteger(env.FARMSLOT_RECORD_PID) };
  if (env.FARMSLOT_RECORD_WINDOW_ID) {
    return { kind: 'window-id', windowId: env.FARMSLOT_RECORD_WINDOW_ID };
  }
  const appWindow: RecordingTarget = {
    kind: 'app-window',
    appName: env.FARMSLOT_RECORD_APP_NAME ?? 'Simulator',
    windowName: env.FARMSLOT_RECORD_WINDOW_NAME ?? 'Simulator',
  };
  if (env.FARMSLOT_RECORD_APP_NAME || env.FARMSLOT_RECORD_WINDOW_NAME) return appWindow;
  const android = env.ADB_SERIAL ?? env.ANDROID_SERIAL ?? env.ANDROID_DEVICE;
  if (normalizeNativePlatform(env.PLATFORM) === 'android' && android)
    return { kind: 'android-device', serial: android };
  const simulator = env.SIMULATOR ?? env.IOS_SIMULATOR;
  if (simulator) return { kind: 'simulator', device: simulator };
  return appWindow;
}

export function resolveExpoVideoRecorder(env: Record<string, string | undefined>): VideoRecorder {
  if (
    env.FARMSLOT_RECORD_PID ||
    env.FARMSLOT_RECORD_WINDOW_ID ||
    env.FARMSLOT_RECORD_APP_NAME ||
    env.FARMSLOT_RECORD_WINDOW_NAME
  ) {
    return createCaptureHelperVideoRecorder();
  }
  const target = resolveExpoRecordingTarget(env);
  if (target.kind === 'android-device') return createAndroidVideoRecorder(target.serial);
  if (target.kind === 'simulator') return createIosSimulatorVideoRecorder(target.device);
  return createCaptureHelperVideoRecorder();
}

type CloseableUiTransport = UiActionTransport & {
  close?(): Promise<void>;
  env?: Record<string, string | undefined>;
  runtimeCommandEnv?: Record<string, string>;
};

function createExpoUiTransport(options: ExpoRecipeRunOptions): CloseableUiTransport {
  if (options.dryRun === true) {
    return dryRunUiTransport(true);
  }
  let metro: UiActionTransport | undefined;
  const resolveMetro = (): UiActionTransport => {
    metro ??= createMetroRecipeBridgeUiTransport({
      host: options.metroHost ?? process.env.FARMSLOT_RECIPE_METRO_HOST ?? '127.0.0.1',
      port: options.metroPort ?? resolveMetroRecipeBridgePort(),
    });
    return metro;
  };
  const native = resolveAgentDeviceTransport();
  if (!native) {
    return {
      execute(action, node, context) {
        return resolveMetro().execute(action, node, context);
      },
      observe(refs, node, context) {
        return resolveMetro().observe!(refs, node, context);
      },
    };
  }
  return {
    env: native.env,
    runtimeCommandEnv: native.runtimeCommandEnv,
    execute(action, node, context) {
      return isNativeUiAction(action)
        ? native.execute(action, node, context)
        : resolveMetro().execute(action, node, context);
    },
    observe(refs, node, context) {
      return native.observe!(refs, node, context);
    },
    close() {
      return native.close();
    },
  };
}

function resolveAgentDeviceTransport():
  | (AgentDeviceUiTransport & {
      env: Record<string, string | undefined>;
      runtimeCommandEnv: Record<string, string>;
    })
  | undefined {
  const platform = normalizeNativePlatform(process.env.PLATFORM);
  const device =
    platform === 'ios'
      ? (process.env.IOS_SIMULATOR ?? process.env.SIMULATOR)
      : (process.env.ADB_SERIAL ?? process.env.ANDROID_SERIAL ?? process.env.ANDROID_DEVICE);
  const app = process.env.FARMSLOT_RECIPE_APP_ID;
  if (!platform || !device || !app) return undefined;
  const slot = process.env.FARMSLOT_SLOT_ID ?? path.basename(process.env.RUNTIME_DIR ?? 'local');
  const deviceKey = device.replace(/[^a-zA-Z0-9._-]/gu, '-');
  // Keep the runner-generated session name authoritative so existing Companion proofs
  // looking up `farmslot-<slot>-<pid>` never diverge from the active runner session.
  const session = `farmslot-${slot}-${process.pid}`.replace(/[^a-zA-Z0-9._-]/gu, '-');
  const stateDir = path.resolve(
    process.env.FARMSLOT_AGENT_DEVICE_STATE_DIR ??
      path.join(os.tmpdir(), 'farmslot-agent-device', deviceKey),
  );
  const transport = createAgentDeviceUiTransport({
    platform,
    device,
    app,
    session,
    stateDir,
  });
  return {
    ...transport,
    // Keep stateDir bound to exact-plan approval while clearing any caller-supplied session
    // override from the plan; the PID-scoped runner session is injected only into command nodes.
    env: {
      FARMSLOT_AGENT_DEVICE_SESSION: undefined,
      FARMSLOT_AGENT_DEVICE_STATE_DIR: stateDir,
    },
    runtimeCommandEnv: {
      FARMSLOT_AGENT_DEVICE_SESSION: session,
    },
  };
}

function normalizeNativePlatform(value: string | undefined): 'ios' | 'android' | undefined {
  if (value?.startsWith('ios')) return 'ios';
  if (value?.startsWith('android')) return 'android';
  return undefined;
}

function normalizeRecipeAdapter(value: string | undefined): 'ios' | 'android' | 'web' | undefined {
  return normalizeNativePlatform(value) ?? (value?.startsWith('web') ? 'web' : undefined);
}

function isNativeUiAction(action: string): boolean {
  return (NATIVE_UI_ACTIONS as readonly string[]).includes(action);
}

function dryRunUiTransport(isDryRun: boolean): UiActionTransport {
  return {
    async execute(action, node, context) {
      if (!isDryRun) {
        throw new Error(
          `${action} requires a project live UI bridge. Run with --dry-run for scaffold validation or configure a project transport.`,
        );
      }
      return {
        output: {
          ok: true,
          dryRun: true,
          action,
          nodeId: context.nodeId,
          intent: typeof node.intent === 'string' ? node.intent : undefined,
        },
      };
    },
    async observe() {
      return {};
    },
  };
}

function defaultArtifactsDir(recipePath: string): string {
  const slug = path
    .basename(recipePath)
    .replace(/\.recipe\.json$/u, '')
    .replace(/\.json$/u, '');
  return path.join('.agent', 'recipe-runs', `${slug}-${timestamp()}`);
}

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/gu, '-');
}
