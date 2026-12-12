#!/usr/bin/env node
/**
 * Farmslot Command Center Recipe v1 runner — CDP UI transport + core adapters.
 *
 * Usage:
 *   node apps/command-center/scripts/agentic/run-recipe.mjs <recipe.json> \
 *     --artifacts-dir <dir> \
 *     --action-manifest <manifest.json> \
 *     [--project-root <dir>] \
 *     [--cdp-port <port>] \
 *     [--ui-url <url>] \
 *     [--gateway-port <port>] \
 *     [--slot-id <id>] \
 *     [--run-id <id>] \
 *     [--recipe-run-id <id>] \
 *     [--slow <ms>] \
 *     [--record-video=full-run] \
 *     [--stop-after-node <node-id>] \
 *     [--json]
 */
import { execFile } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { cdpListenerPids, connectBrowserCdp, placeWindow } from '@farmslot/adapter-web/browser-cdp';
import { selectPageTarget } from '@farmslot/adapter-web/page-target';
import { isRecipeFlowUpdate } from '@farmslot/protocol/recipe';
import {
  applyTaskLocalInvocationTrust,
  createCaptureHelperVideoRecorder,
  createCdpVideoRecorder,
  createRecipeRunner,
  loadRecipeLibraries,
  resolveRecipeLibrarySources,
  resolveRecipeTrustInput,
} from '@farmslot/recipe-runner';
import { createStandardCoreAdapters } from '@farmslot/recipe-runner/adapters/core';
import { createStandardUiAdapters } from '@farmslot/recipe-runner/adapters/ui';
import { parseRecipeParamAssignments } from '@farmslot/recipe-runner/cli/support';
import {
  CdpWebPage,
  createCdpWebUiTransport,
  listCdpTargets,
} from '@farmslot/recipe-runner/runtime/cdp';

import { openRecipeTab, resolveRecipeGateway, signInRecipePage } from './gateway-sign-in.mjs';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const {
  requireHandoffAcceptanceCriteria,
  setDerivedClaims,
} = require('@farmslot/agent-runtime/scripts/acceptance-ledger.cjs');
const {
  recordRecipeAttemptSelection,
} = require('@farmslot/agent-runtime/scripts/retained-recipe-attempt.cjs');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../../..');

export const COMMAND_CENTER_RECIPE_SOURCE = Object.freeze({
  kind: 'operator',
  trust: 'trusted',
  name: '@farmslot/command-center',
});

export function resolveCommandCenterRecipeTrust(env = process.env) {
  return resolveRecipeTrustInput({}, env);
}

/** Consume the task's registration and transport only a selected engine result. */
export async function runCommandCenterTaskRecipe(runner, request, configuredTaskDir) {
  const taskDir = configuredTaskDir ? path.resolve(request.projectRoot, configuredTaskDir) : null;
  const result = await runner.run({
    ...request,
    ...(taskDir
      ? {
          claims: requireHandoffAcceptanceCriteria(taskDir).map(({ id, text }) => ({
            id,
            claim: text,
          })),
        }
      : {}),
  });
  if (
    taskDir &&
    result.status === 'pass' &&
    recordRecipeAttemptSelection(taskDir, path.dirname(result.tracePath))
  ) {
    const packageRoot = path.dirname(result.claimsPath);
    const realTask = await realpath(taskDir);
    setDerivedClaims(taskDir, {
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
}

function die(message, code = 1) {
  console.error(message);
  process.exit(code);
}

function parseArgs(argv) {
  const positional = [];
  const options = {
    artifactsDir: '',
    actionManifest: '',
    projectRoot: REPO_ROOT,
    cdpPort: Number(process.env.FARMSLOT_CDP_PORT ?? 9323),
    uiUrl: process.env.FARMSLOT_UI_URL ?? '',
    gatewayPort: process.env.GATEWAY_PORT ?? '',
    slotId: process.env.FARMSLOT_SLOT_ID ?? '',
    runId: process.env.FARMSLOT_RUN_ID ?? '',
    recipeRunId: process.env.FARMSLOT_RECIPE_RUN_ID ?? '',
    slowMs: 0,
    recordVideo: false,
    recordMaxFps: 15,
    recordMaxSize: 1080,
    recordAppName: process.env.FARMSLOT_RECORD_APP_NAME ?? 'Google Chrome',
    recordWindowName: process.env.FARMSLOT_RECORD_WINDOW_NAME ?? '',
    recordPid: 0,
    json: false,
    paramAssignments: [],
    stopAfterNode: '',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--artifacts-dir') {
      options.artifactsDir = argv[++i] ?? '';
      continue;
    }
    if (arg.startsWith('--artifacts-dir=')) {
      options.artifactsDir = arg.slice('--artifacts-dir='.length);
      continue;
    }
    if (arg === '--action-manifest') {
      options.actionManifest = argv[++i] ?? '';
      continue;
    }
    if (arg.startsWith('--action-manifest=')) {
      options.actionManifest = arg.slice('--action-manifest='.length);
      continue;
    }
    if (arg === '--project-root') {
      options.projectRoot = path.resolve(argv[++i] ?? '.');
      continue;
    }
    if (arg.startsWith('--project-root=')) {
      options.projectRoot = path.resolve(arg.slice('--project-root='.length));
      continue;
    }
    if (arg === '--cdp-port') {
      options.cdpPort = Number(argv[++i]);
      continue;
    }
    if (arg.startsWith('--cdp-port=')) {
      options.cdpPort = Number(arg.slice('--cdp-port='.length));
      continue;
    }
    if (arg === '--ui-url') {
      options.uiUrl = argv[++i] ?? '';
      continue;
    }
    if (arg.startsWith('--ui-url=')) {
      options.uiUrl = arg.slice('--ui-url='.length);
      continue;
    }
    if (arg === '--gateway-port') {
      options.gatewayPort = argv[++i] ?? '';
      continue;
    }
    if (arg.startsWith('--gateway-port=')) {
      options.gatewayPort = arg.slice('--gateway-port='.length);
      continue;
    }
    if (arg === '--slot-id') {
      options.slotId = argv[++i] ?? '';
      continue;
    }
    if (arg.startsWith('--slot-id=')) {
      options.slotId = arg.slice('--slot-id='.length);
      continue;
    }
    if (arg === '--run-id') {
      options.runId = argv[++i] ?? '';
      continue;
    }
    if (arg.startsWith('--run-id=')) {
      options.runId = arg.slice('--run-id='.length);
      continue;
    }
    if (arg === '--recipe-run-id') {
      options.recipeRunId = argv[++i] ?? '';
      continue;
    }
    if (arg.startsWith('--recipe-run-id=')) {
      options.recipeRunId = arg.slice('--recipe-run-id='.length);
      continue;
    }
    if (arg === '--slow') {
      options.slowMs = Number(argv[++i]);
      continue;
    }
    if (arg.startsWith('--slow=')) {
      options.slowMs = Number(arg.slice('--slow='.length));
      continue;
    }
    if (arg === '--record-video' || arg === '--record-video=full-run') {
      options.recordVideo = true;
      continue;
    }
    if (arg === '--record-max-fps') {
      options.recordMaxFps = Number(argv[++i]);
      continue;
    }
    if (arg.startsWith('--record-max-fps=')) {
      options.recordMaxFps = Number(arg.slice('--record-max-fps='.length));
      continue;
    }
    if (arg === '--record-max-size') {
      options.recordMaxSize = Number(argv[++i]);
      continue;
    }
    if (arg.startsWith('--record-max-size=')) {
      options.recordMaxSize = Number(arg.slice('--record-max-size='.length));
      continue;
    }
    if (arg === '--record-app-name') {
      options.recordAppName = argv[++i] ?? '';
      continue;
    }
    if (arg.startsWith('--record-app-name=')) {
      options.recordAppName = arg.slice('--record-app-name='.length);
      continue;
    }
    if (arg === '--record-window-name') {
      options.recordWindowName = argv[++i] ?? '';
      continue;
    }
    if (arg.startsWith('--record-window-name=')) {
      options.recordWindowName = arg.slice('--record-window-name='.length);
      continue;
    }
    if (arg === '--record-pid') {
      options.recordPid = Number(argv[++i]);
      continue;
    }
    if (arg.startsWith('--record-pid=')) {
      options.recordPid = Number(arg.slice('--record-pid='.length));
      continue;
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg === '--stop-after-node') {
      options.stopAfterNode = argv[++i] ?? '';
      if (!options.stopAfterNode || options.stopAfterNode.startsWith('-')) {
        die('--stop-after-node requires a node id.');
      }
      continue;
    }
    if (arg.startsWith('--stop-after-node=')) {
      options.stopAfterNode = arg.slice('--stop-after-node='.length);
      if (!options.stopAfterNode) die('--stop-after-node requires a node id.');
      continue;
    }
    if (arg.startsWith('--input=')) {
      options.paramAssignments.push(arg.slice('--input='.length));
      continue;
    }
    if (arg === '--input') {
      options.paramAssignments.push(argv[++i] ?? '');
      continue;
    }
    if (arg.startsWith('-')) die(`Unknown option: ${arg}`);
    positional.push(arg);
  }

  if (!positional[0]) die('Missing recipe path.');
  if (!options.artifactsDir) die('Missing --artifacts-dir.');
  if (!options.actionManifest) die('Missing --action-manifest.');
  if (!Number.isInteger(options.cdpPort) || options.cdpPort <= 0) {
    die(`Invalid --cdp-port: ${options.cdpPort}`);
  }

  return {
    recipePath: path.resolve(positional[0]),
    options,
  };
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, 'utf8'));
}

async function resolveUiUrl(projectRoot, explicit) {
  if (explicit) return explicit.replace(/\/$/, '');
  const portEnv = path.join(projectRoot, '.env.ports');
  try {
    const raw = await readFile(portEnv, 'utf8');
    const match = raw.match(/^VITE_PORT=(\d+)/m);
    if (match) return `http://localhost:${match[1]}`;
  } catch {
    // .env.ports is optional outside sandbox worktrees.
  }
  return 'http://localhost:5174';
}

export function commandCenterRecipeParams(recipe, runtimeParams, explicitParams = {}) {
  const properties = recipe?.paramsSchema?.properties;
  const declared =
    properties && typeof properties === 'object' && !Array.isArray(properties)
      ? new Set(Object.keys(properties))
      : new Set();
  return {
    ...Object.fromEntries(Object.entries(runtimeParams).filter(([key]) => declared.has(key))),
    ...explicitParams,
  };
}

export function commandCenterActionManifest(manifest, implementedActions) {
  const actions =
    manifest?.actions && typeof manifest.actions === 'object' && !Array.isArray(manifest.actions)
      ? Object.fromEntries(
          Object.entries(manifest.actions).filter(([action]) => implementedActions.has(action)),
        )
      : {};
  const declared = new Set(Object.keys(actions));
  const observers = Array.isArray(manifest?.observers)
    ? manifest.observers.flatMap((observer) => {
        if (!observer || typeof observer !== 'object' || Array.isArray(observer)) return [];
        const defaultFor = Array.isArray(observer.default_for)
          ? observer.default_for.filter((action) => declared.has(action))
          : [];
        return defaultFor.length ? [{ ...observer, default_for: defaultFor }] : [];
      })
    : [];

  return {
    $schema: manifest?.$schema,
    actions,
    ...(observers.length ? { observers } : {}),
  };
}

export function recipeUsesAnyAction(recipe, actions) {
  const pending = [recipe];
  while (pending.length > 0) {
    const value = pending.pop();
    if (!value || typeof value !== 'object') continue;
    if (!Array.isArray(value) && typeof value.action === 'string' && actions.has(value.action)) {
      return true;
    }
    pending.push(...(Array.isArray(value) ? value : Object.values(value)));
  }
  return false;
}

function recipeCallRefs(recipe) {
  const refs = [];
  const pending = [recipe];
  while (pending.length > 0) {
    const value = pending.pop();
    if (!value || typeof value !== 'object') continue;
    if (
      !Array.isArray(value) &&
      value.action === 'call' &&
      typeof value.ref === 'string' &&
      value.ref.trim()
    ) {
      refs.push(value.ref.trim());
    }
    pending.push(...(Array.isArray(value) ? value : Object.values(value)));
  }
  return refs;
}

export async function recipeGraphUsesAnyAction(recipe, actions, librarySources = []) {
  if (recipeUsesAnyAction(recipe, actions)) return true;
  const pending = recipeCallRefs(recipe);
  if (pending.length === 0 || librarySources.length === 0) return false;

  const { recipes } = await loadRecipeLibraries(librarySources, { adapter: 'web' });
  const visited = new Set();
  while (pending.length > 0) {
    const ref = pending.pop();
    if (visited.has(ref)) continue;
    visited.add(ref);
    const dependency = recipes.get(ref);
    if (!dependency) continue;
    if (recipeUsesAnyAction(dependency.document, actions)) return true;
    pending.push(...recipeCallRefs(dependency.document));
  }
  return false;
}

function hashFromNavigateTarget(target) {
  if (!target || typeof target !== 'string') return '';
  const hashIndex = target.indexOf('#');
  if (hashIndex < 0) return '';
  return target.slice(hashIndex);
}

function normalizeNavigateUrl(target, uiBaseUrl) {
  if (!target || typeof target !== 'string') return target;
  if (target.startsWith('http://') || target.startsWith('https://')) return target;
  const base = uiBaseUrl.replace(/\/$/, '');
  if (target.startsWith('#')) return `${base}/${target}`;
  if (target.startsWith('/')) return `${base}${target}`;
  return `${base}/#${target.replace(/^#/, '')}`;
}

function wrapTransportWithSlow(transport, slowMs) {
  if (!slowMs || slowMs <= 0) return transport;
  return {
    async execute(action, node, context) {
      const result = await transport.execute(action, node, context);
      await new Promise((resolve) => setTimeout(resolve, slowMs));
      return result;
    },
    ...(transport.observe
      ? { observe: (refs, node, context) => transport.observe(refs, node, context) }
      : {}),
    ...(transport.withScrollSession
      ? {
          async withScrollSession(request, node, context, use) {
            const result = await transport.withScrollSession(request, node, context, use);
            await new Promise((resolve) => setTimeout(resolve, slowMs));
            return result;
          },
        }
      : {}),
  };
}

export function commandCenterHudNode(node) {
  if (node.clear === true || !isRecipeFlowUpdate(node.recipe_flow)) return node;

  const { progress, ancestry } = node.recipe_flow;
  const updated = { ...node, progress: { ...node.progress, ...progress } };
  if (!ancestry || ancestry.breadcrumbs.length < 2) return updated;

  const path = ancestry.breadcrumbs.map(({ label }) => label).join(' › ');
  if (typeof node.error === 'string' && node.error.trim()) {
    // The CDP renderer gives the detail row to errors.
    const intent = node.intent ?? node.text ?? node.node_id ?? node.recipe_flow.activeId;
    return { ...updated, intent: `${intent} · ${path}` };
  }
  const detail =
    node.display?.showDetail === true && typeof node.detail === 'string'
      ? `${path} · ${node.detail}`
      : path;
  return { ...updated, detail, display: { ...node.display, showDetail: true } };
}

function wrapCommandCenterTransport(transport, uiBaseUrl) {
  return {
    async execute(action, node, context) {
      if (action === 'ui.navigate') {
        const rawTarget = node.url ?? node.target;
        const normalized = normalizeNavigateUrl(
          typeof rawTarget === 'string' ? rawTarget : String(rawTarget ?? ''),
          uiBaseUrl,
        );
        return transport.execute(action, { ...node, url: normalized, target: normalized }, context);
      }
      return transport.execute(
        action,
        action === 'app.hud' ? commandCenterHudNode(node) : node,
        context,
      );
    },
    ...(transport.observe
      ? { observe: (refs, node, context) => transport.observe(refs, node, context) }
      : {}),
    ...(transport.withScrollSession
      ? {
          withScrollSession: (request, node, context, use) =>
            transport.withScrollSession(request, node, context, use),
        }
      : {}),
  };
}

export function selectCommandCenterTarget(targets, uiUrl, preferredHash) {
  const origin = new URL(uiUrl).origin;
  const selected = selectPageTarget(targets, { origin, hash: preferredHash });
  if (!selected) {
    throw new Error(
      `No Command Center tab for ${origin}. Open the configured UI before running its recipe.`,
    );
  }
  return selected;
}

async function connectPage(cdpPort, preferredHash, uiUrl, tabId) {
  const targets = await listCdpTargets('127.0.0.1', cdpPort);
  const target = tabId
    ? targets.find(({ id }) => id === tabId)
    : selectCommandCenterTarget(targets, uiUrl, preferredHash);
  if (!target) throw new Error('The signed-in tab of this recipe run is gone.');
  const page = await CdpWebPage.connectToTarget(target);
  // Background targets can accept CDP calls while dropping native control interactions.
  try {
    await page.session.call('Page.bringToFront');
    return page;
  } catch (error) {
    page.close();
    throw error;
  }
}

// A tab that only this run uses. It closes with `browser`.
async function openSignedInTab(cdpPort, uiUrl, gateway) {
  const browser = await connectBrowserCdp(cdpPort, { timeoutMs: 5000 });
  const tabId = await openRecipeTab(browser);
  const page = await connectPage(cdpPort, '', uiUrl, tabId);
  try {
    await signInRecipePage(page, uiUrl, gateway);
  } finally {
    page.close();
  }
  return { browser, tabId };
}

// The recipe Chrome's pid on its CDP port. lsof runs synchronously, so its wait is
// bounded. A timeout fails the recording: falling back to the shared window title
// could record the operator's own Command Center window instead.
export async function pidListeningOnPort(port, listenerPids = cdpListenerPids) {
  try {
    return listenerPids(port, undefined, { deadline: Date.now() + 5000 })[0];
  } catch (error) {
    if (error?.code === 'CDP_TIMEOUT') {
      throw new Error(
        `Could not prove which process holds CDP port ${port} (lsof timed out), so the recording window is unknown. Next: rerun, or pass --record-pid <pid> or --record-window-name <name>.`,
      );
    }
    // No listener proof (lsof missing or nothing listening): record by window instead.
    return undefined;
  }
}

async function resolveWebVideoRecorder(cdpPort, captureHelperPath, tabId) {
  // capture-helper records the browser's largest window, which can be the slot's own tab.
  if (tabId) return createCdpVideoRecorder({ cdpPort });
  // A busy host capture slot falls back to CDP at once instead of waiting for it.
  const captureRecorder = createCaptureHelperVideoRecorder({
    captureHelperPath,
    captureSlotWaitMs: 0,
  });
  const captureDoctor = await captureRecorder.doctor?.();
  if (captureDoctor?.ok) return captureRecorder;
  const cdpRecorder = createCdpVideoRecorder({ cdpPort, urlIncludes: '#fleet' });
  const cdpDoctor = await cdpRecorder.doctor();
  if (cdpDoctor.ok) {
    // Be precise: doctor failure is not "not installed". Common causes: PATH in the
    // recipe child, stale CAPTURE_HELPER_PATH, off-screen window at record time.
    console.warn(
      `[run-recipe] capture-helper video doctor not ok (code=${captureDoctor?.code ?? 'unknown'}; ${captureDoctor?.message ?? 'no message'}). Falling back to ${cdpRecorder.name}. This does NOT mean capture-helper is uninstalled — verify with: command -v capture-helper && capture-helper doctor --json`,
    );
    return cdpRecorder;
  }
  throw new Error(
    `No web video recorder available. capture-helper doctor: code=${captureDoctor?.code ?? 'unknown'} message=${captureDoctor?.message ?? 'unknown'}. CDP: ${cdpDoctor.message}. Verify capture-helper with: command -v capture-helper && capture-helper doctor --json`,
  );
}

export async function resolveRecordingTarget(options, deps = {}) {
  const pidOnPort = deps.pidListeningOnPort ?? pidListeningOnPort;
  const captureTarget = deps.resolveCaptureHelperTarget ?? resolveCaptureHelperTarget;
  if (options.recordPid > 0) {
    return { kind: 'pid', pid: options.recordPid };
  }
  // Only an EXPLICITLY configured window name may pick a window by title. The old
  // default 'Farmslot Command Center' is shared by every slot's UI and the operator's
  // own browser tabs, so matching it implicitly recorded the wrong window (e.g. ff-2's
  // recipe video captured mme-5). Without an explicit name we anchor on the recipe's
  // own CDP Chrome (cdpPort) — deterministic and slot-specific.
  const explicitWindowName =
    options.recordWindowName || process.env.FARMSLOT_RECORD_WINDOW_NAME || '';
  const appName = options.recordAppName;
  if (explicitWindowName) {
    try {
      const parsed = await captureTarget([
        '--app-name',
        appName,
        '--window-name',
        explicitWindowName,
      ]);
      if (parsed.selected?.id != null) {
        return { kind: 'window-id', windowId: String(parsed.selected.id) };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        `[run-recipe] capture-helper window resolve failed (${explicitWindowName}): ${message}`,
      );
    }
  }
  const cdpPid = await pidOnPort(options.cdpPort);
  if (cdpPid) return { kind: 'pid', pid: cdpPid };
  return {
    kind: 'app-window',
    appName,
    windowName: explicitWindowName || 'Farmslot Command Center',
  };
}

// The run needs a recording target for any recorder, but only capture-helper uses it:
// the CDP recorder captures by port, so it gets the descriptor without the lsof lookup.
export async function resolveRunRecordingTarget(recorderName, options, deps = {}) {
  if (options.tabId)
    return { kind: 'cdp-page', host: '127.0.0.1', port: options.cdpPort, targetId: options.tabId };
  if (recorderName === 'capture-helper') return resolveRecordingTarget(options, deps);
  return resolveRecordingTarget(options, { ...deps, pidListeningOnPort: async () => undefined });
}

function parseCaptureHelperJson(stdout, stderr = '') {
  const combined = `${stdout}\n${stderr}`.trim();
  if (!combined) return null;
  const lines = combined.split('\n').map((line) => line.trim());
  const singleLine = lines.find((line) => line.startsWith('{') && line.endsWith('}'));
  if (singleLine) {
    try {
      return JSON.parse(singleLine);
    } catch {
      // fall through
    }
  }
  const start = combined.indexOf('{');
  const end = combined.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(combined.slice(start, end + 1));
  } catch {
    return null;
  }
}

function captureHelperBin() {
  return (
    process.env.CAPTURE_HELPER_PATH ?? process.env.SITEED_CAPTURE_HELPER_BIN ?? 'capture-helper'
  );
}

async function resolveCaptureHelperTarget(selectorArgs) {
  const { stdout, stderr } = await execFileAsync(captureHelperBin(), [
    'resolve',
    ...selectorArgs,
    '--json',
  ]);
  const parsed = parseCaptureHelperJson(stdout, stderr);
  if (!parsed) {
    throw new Error(`${stdout}\n${stderr}`.trim() || 'capture-helper resolve returned no JSON');
  }
  return parsed;
}

const RECORDING_WINDOW_BOUNDS = { left: 200, top: 150, width: 1200, height: 800 };

// Move the recipe's own Chrome window over its CDP port: no lookup by app name
// (which picks whichever Chrome is frontmost) and no activation.
async function placeRecipeWindow(cdpPort, uiUrl, bounds) {
  const target = selectCommandCenterTarget(await listCdpTargets('127.0.0.1', cdpPort), uiUrl, '');
  const browser = await connectBrowserCdp(cdpPort, { timeoutMs: 5000 });
  try {
    await placeWindow(browser.send, target.id, bounds);
  } finally {
    browser.close();
  }
}

// A minimized or off-display window records nothing: place the recipe window on a
// display, then hand capture-helper its window id. Chrome stays in the background,
// so capture-helper may report it onScreen: false; it still records it.
async function ensureCapturableRecordingTarget(target, placeRecordingWindow) {
  if (process.platform !== 'darwin') return target;

  const selectorArgs =
    target.kind === 'pid'
      ? ['--pid', String(target.pid)]
      : target.kind === 'window-id'
        ? ['--window-id', target.windowId]
        : ['--app-name', target.appName, '--window-name', target.windowName];

  try {
    await placeRecordingWindow(RECORDING_WINDOW_BOUNDS);
    const parsed = await resolveCaptureHelperTarget(selectorArgs);
    if (parsed.selected?.id != null) {
      return { kind: 'window-id', windowId: String(parsed.selected.id) };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[run-recipe] capture target preflight skipped: ${message}`);
  }
  return target;
}

export function withCapturableRecordingTarget(recorder, prepareTarget) {
  return {
    ...recorder,
    doctor: recorder.doctor?.bind(recorder),
    async start(request) {
      return recorder.start({ ...request, target: await prepareTarget(request.target) });
    },
  };
}

async function main() {
  const { recipePath, options } = parseArgs(process.argv.slice(2));
  const uiUrl = await resolveUiUrl(options.projectRoot, options.uiUrl);
  const recipeRaw = await readJson(recipePath);
  const manifest = await readJson(
    path.isAbsolute(options.actionManifest)
      ? options.actionManifest
      : path.resolve(options.projectRoot, options.actionManifest),
  );

  const farmslotDir =
    process.env.FARMSLOT_DIR ??
    (path.isAbsolute(options.actionManifest)
      ? path.resolve(path.dirname(options.actionManifest), '../../..')
      : path.resolve(options.projectRoot));
  const runtimeParams = {
    ui_url: uiUrl,
    cdp_port: options.cdpPort,
    repo: options.projectRoot,
    farmslot_dir: farmslotDir,
    primary_repo: farmslotDir,
  };
  if (options.gatewayPort) {
    runtimeParams.gateway_port = options.gatewayPort;
    runtimeParams.gateway_url = `ws://127.0.0.1:${options.gatewayPort}/ws`;
  }
  if (options.slotId) {
    runtimeParams.slot_id = options.slotId;
  }
  if (options.runId) {
    runtimeParams.run_id = options.runId;
  }
  if (options.recipeRunId) {
    runtimeParams.recipe_run_id = options.recipeRunId;
  }
  const params = commandCenterRecipeParams(
    recipeRaw,
    runtimeParams,
    parseRecipeParamAssignments(options.paramAssignments),
  );
  const artifactsDir = path.resolve(options.artifactsDir);

  const coreActions = [
    'end',
    'wait',
    'command',
    'assert_file',
    'assert_json',
    'assert_exit_code',
    'assert_output',
    'watch_logs',
    'index_artifacts',
    'state_read',
    'switch',
    'manual',
    'call',
  ];
  const uiActions = [
    'ui.navigate',
    'ui.press',
    'ui.key_press',
    'ui.set_input',
    'ui.scroll',
    'ui.scroll_to',
    'ui.swipe',
    'ui.pan',
    'ui.drag',
    'ui.long_press',
    'ui.wait_for',
    'ui.screenshot',
    'ui.capture_surface',
    'app.status',
    'app.lifecycle',
    'app.hud',
    'app.trace',
  ];
  const implementedActions = new Set([...coreActions, ...uiActions]);
  const filteredManifest = commandCenterActionManifest(manifest, implementedActions);
  const filteredActions = Object.keys(filteredManifest.actions);

  const gateway = await resolveRecipeGateway();
  const trust = resolveCommandCenterRecipeTrust();
  const invocationTrust = trust.source?.trust ?? COMMAND_CENTER_RECIPE_SOURCE.trust;
  const librarySources = applyTaskLocalInvocationTrust(
    await resolveRecipeLibrarySources({ recipePath }),
    invocationTrust,
  );
  const usesPage =
    options.recordVideo ||
    (await recipeGraphUsesAnyAction(recipeRaw, new Set(uiActions), librarySources));

  const { browser, tabId } =
    gateway && usesPage ? await openSignedInTab(options.cdpPort, uiUrl, gateway) : {};
  let preferredHash = '';
  const cdpTransport = createCdpWebUiTransport({
    async getPage(input) {
      if (input.action === 'ui.navigate') {
        preferredHash = hashFromNavigateTarget(String(input.node.url ?? input.node.target ?? ''));
      }
      return connectPage(options.cdpPort, preferredHash, uiUrl, tabId);
    },
  });

  const transport = wrapTransportWithSlow(
    wrapCommandCenterTransport(cdpTransport, uiUrl),
    options.slowMs,
  );

  const webVideoRecorder = options.recordVideo
    ? await resolveWebVideoRecorder(options.cdpPort, captureHelperBin(), tabId)
    : undefined;
  const recordingTarget = options.recordVideo
    ? await resolveRunRecordingTarget(webVideoRecorder?.name, { ...options, tabId })
    : undefined;
  const videoRecorder =
    webVideoRecorder?.name === 'capture-helper'
      ? withCapturableRecordingTarget(webVideoRecorder, (target) =>
          ensureCapturableRecordingTarget(target, (bounds) =>
            placeRecipeWindow(options.cdpPort, uiUrl, bounds),
          ),
        )
      : webVideoRecorder;

  const hudEnabled = filteredActions.includes('app.hud') && usesPage;
  const activeActions = hudEnabled
    ? filteredActions
    : filteredActions.filter((action) => action !== 'app.hud');
  const activeManifest = hudEnabled
    ? filteredManifest
    : commandCenterActionManifest(manifest, new Set(activeActions));
  const runner = createRecipeRunner({
    actionManifest: activeManifest,
    defaultSource: COMMAND_CENTER_RECIPE_SOURCE,
    adapters: [
      ...createStandardUiAdapters({
        transport,
        actions: activeActions,
      }),
      ...createStandardCoreAdapters({
        actions: activeActions,
      }),
    ],
    hud: hudEnabled
      ? {
          title: 'Command Center recipe',
          display: {
            layout: 'docked-bottom',
            position: 'bottom',
            showTitle: false,
            showDebug: false,
          },
        }
      : undefined,
    logger: console,
    recording: {
      videoRecorder:
        videoRecorder ??
        createCaptureHelperVideoRecorder({
          captureHelperPath: captureHelperBin(),
        }),
      targetProvider: {
        async resolveRecordingTarget() {
          if (!recordingTarget) {
            throw new Error('Recording target requested without --record-video.');
          }
          return recordingTarget;
        },
      },
    },
  });

  const result = await runCommandCenterTaskRecipe(
    runner,
    {
      ...trust,
      recipeDocument: recipeRaw,
      recipePath,
      adapter: 'web',
      params,
      ...(librarySources.length ? { librarySources } : {}),
      ...(options.stopAfterNode ? { stopAfterNode: options.stopAfterNode } : {}),
      artifactsDir,
      projectRoot: options.projectRoot,
      recordVideo: options.recordVideo
        ? {
            mode: 'full-run',
            maxFps: options.recordMaxFps,
            maxSize: options.recordMaxSize,
            target: recordingTarget,
          }
        : false,
      env: {
        FARMSLOT_CDP_PORT: String(options.cdpPort),
        ...(tabId ? { FARMSLOT_CDP_TARGET: tabId } : {}),
        FARMSLOT_UI_URL: uiUrl,
        GATEWAY_PORT: String(options.gatewayPort ?? ''),
        FARMSLOT_SLOT_ID: options.slotId,
      },
    },
    process.env.RECIPE_TASK_DIR || process.env.FARMSLOT_TASK_DIR,
  );
  browser?.close();

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Recipe run: ${result.status}`);
    console.log(`Artifacts: ${result.artifactManifestPath}`);
  }

  if (result.status !== 'pass') process.exit(1);
}

// Only run the CLI when executed directly, not when imported for isolated tests.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((error) => {
    die(error instanceof Error ? error.message : String(error), 2);
  });
}
