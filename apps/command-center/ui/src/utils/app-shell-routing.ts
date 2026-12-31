import type { FeatureFlagsMap, GatewayWorkspaceAccess } from '@farmslot/protocol';
import {
  hasLegacyPlanBacklogParams,
  isRunInventoryView,
  nameWorkbenchFacet,
  normalizeViewAliasRoute,
  PLAN_ALIAS_ROUTE_TABS,
} from '@farmslot/protocol/surfaces/view-links';

import {
  isShellRouteEnabled,
  normalizeShellHashPath,
  type ShellRoute,
} from '../components/app-shell-nav-model.js';
import { shouldShowCopilotOverlayTrigger } from '../components/chat/copilot-overlay-trigger.js';
import type { ConnectionState } from '../gateway-client.js';
import { normalizeGatewayWebSocketUrl, resolveGatewayConnectionSource } from '../gateway-url.js';

import {
  readStoredGatewayConnectionHints,
  storeOnboardingGatewayUrl,
} from './app-shell-storage.js';
import { runInventoryHash } from './run-inventory-hash.js';
import { buildHash, hashParams, navigateHash } from './url-state.js';

interface ImportMetaWithEnv extends ImportMeta {
  env?: Record<string, string | undefined>;
}

export const VALID_SHELL_ROUTES: ReadonlySet<ShellRoute> = new Set<ShellRoute>([
  'home',
  'onboarding',
  'native',
  'copilot',
  'fleet',
  'terminal',
  'devices',
  'dispatch',
  'plan',
  'prs',
  'decisions',
  'drops',
  'evals',
  'finetune',
  'intelligence',
  'analytics',
  'config',
  'import',
  'doctor',
]);

export interface ParsedShellHashResult {
  decisionGateParam: string;
  nativeSessionParam: string;
  nativeNodeParam: string;
  route?: ShellRoute;
  slotParam?: string;
  runParam?: string;
  familyParam?: string;
  familyRunParam?: string;
  configParam?: string;
  compareIdA?: string;
  compareIdB?: string;
  terminalRunParam?: string;
  terminalLaunchParam?: string;
  devCaptureMode?: boolean;
  replaceHash?: string;
  shouldLoadDevHarness?: boolean;
  closeCommandPalette?: boolean;
  closeCopilotOverlay?: boolean;
}

export interface ResolveShellHashInput {
  currentHash: string;
  access: GatewayWorkspaceAccess;
  connection: ConnectionState;
  featureFlags: FeatureFlagsMap;
  defaultRoute: ShellRoute;
}

export function isDevCaptureHash(raw: string): boolean {
  const hash = raw.split('?')[0];
  if (hash !== 'dev' && !hash.startsWith('dev/')) return false;
  const query = raw.includes('?') ? raw.slice(raw.indexOf('?') + 1) : '';
  const params = new URLSearchParams(query);
  return params.get('capture') === '1' || params.get('demo') === '1' || params.get('focus') === '1';
}

export function isDevRouteHash(
  hash = typeof location !== 'undefined' ? location.hash : '',
): boolean {
  return hash.startsWith('#dev/');
}

export function isLocalhostOrigin(): boolean {
  return typeof location !== 'undefined' && location.hostname === 'localhost';
}

export function currentLocationSnapshot(): { hash: string; href: string } {
  if (typeof location === 'undefined') return { hash: '', href: '' };
  return { hash: location.hash, href: location.href };
}

export function reloadWindow(): void {
  if (typeof window !== 'undefined') window.location.reload();
}

export interface DefaultRouteInput {
  featureFlags: FeatureFlagsMap;
  isGlobalAdmin: boolean;
  isDesktop: boolean;
}

export function resolveDefaultRouteForEmptyHash(input: DefaultRouteInput): ShellRoute {
  if (input.isGlobalAdmin || input.isDesktop) return 'home';
  const env = (import.meta as ImportMetaWithEnv).env ?? {};
  const devGatewayPort = env.DEV ? env.VITE_FARMSLOT_DEV_GATEWAY_PORT : undefined;
  const stored = readStoredGatewayConnectionHints();
  const source = resolveGatewayConnectionSource(
    env.VITE_FARMSLOT_GATEWAY_URL,
    location,
    stored.candidates,
    stored.url,
    stored.source,
    devGatewayPort,
  );
  return source === 'implicit' ? 'onboarding' : 'home';
}

/** `#settings`, `#settings/<path>`, and `#inbox` are shell conveniences, not shared routes. */
function isCanonicalizedShellAlias(path: string): boolean {
  return path === 'inbox' || path === 'settings' || path.startsWith('settings/');
}

function isEmptyHash(hash: string): boolean {
  return !hash || hash === '#' || hash.startsWith('#?');
}

function parsePrefixedShellRoute(
  hash: string,
  raw: string,
  selection: URLSearchParams,
): Partial<ParsedShellHashResult> | null {
  if (hash === 'dev' || hash.startsWith('dev/')) {
    return { route: 'dev', shouldLoadDevHarness: true };
  }
  if (hash === 'runs/compare') {
    const params = new URLSearchParams(raw.includes('?') ? raw.split('?')[1] : '');
    return {
      route: 'run-compare',
      compareIdA: params.get('a') ?? '',
      compareIdB: params.get('b') ?? '',
    };
  }
  if (hash.startsWith('run/')) return { route: 'run', runParam: hash.slice(4) };
  if (hash.startsWith('family/')) {
    const params = new URLSearchParams(raw.includes('?') ? raw.split('?')[1] : '');
    return {
      route: 'family',
      familyParam: hash.slice(7),
      familyRunParam: params.get('run') ?? '',
    };
  }
  if (hash.startsWith('slot/')) {
    const rest = hash.slice(5);
    return {
      route: 'slot',
      slotParam: rest.endsWith('/workspace') ? rest.slice(0, -'/workspace'.length) : rest,
    };
  }
  if (hash === 'terminal' && isRunInventoryView(selection)) return { route: 'runs', slotParam: '' };
  if (hash.startsWith('terminal/')) return { route: 'terminal', slotParam: hash.slice(9) };
  if (hash.startsWith('config/')) return { route: 'config', configParam: hash.slice(7) };
  if (hash === 'violations') return { route: 'intelligence', replaceHash: '#intelligence' };
  if (hash === 'clipboard') {
    return { route: 'drops', replaceHash: buildHash('drops', selection) };
  }
  const planAliasTab = PLAN_ALIAS_ROUTE_TABS[hash];
  if (planAliasTab) {
    const params = new URLSearchParams(selection);
    params.set('tab', planAliasTab);
    return { route: 'plan', replaceHash: buildHash('plan', params) };
  }
  if (hash === 'plan' && !selection.get('tab') && hasLegacyPlanBacklogParams(selection)) {
    const params = new URLSearchParams(selection);
    params.set('tab', 'queue');
    return { route: 'plan', replaceHash: buildHash('plan', params) };
  }
  return null;
}

function resolveNonFarmHashState(
  base: ParsedShellHashResult,
  currentHash: string,
  access: Exclude<GatewayWorkspaceAccess, 'farm'>,
  selection: URLSearchParams,
): ParsedShellHashResult {
  const path = currentHash.replace('#', '').split('?')[0];
  // A member has two pages: their pull requests, and Chat on a machine of theirs.
  const route: ShellRoute | undefined =
    access === 'member' && path !== 'native' ? 'prs' : access === 'none' ? undefined : 'native';
  const replaceHash =
    route && (access === 'member' ? path !== route : isEmptyHash(currentHash))
      ? buildHash(route, selection)
      : undefined;
  return {
    ...base,
    closeCommandPalette: true,
    closeCopilotOverlay: true,
    ...(route ? { route } : {}),
    ...(replaceHash ? { replaceHash } : {}),
  };
}

function resolveDirectFarmRoute(
  hash: string,
  connection: ConnectionState,
  featureFlags: FeatureFlagsMap,
  devCaptureMode: boolean,
  initialReplaceHash: string | undefined,
): Partial<ParsedShellHashResult> {
  let route: ShellRoute = VALID_SHELL_ROUTES.has(hash as ShellRoute)
    ? (hash as ShellRoute)
    : 'fleet';
  let replaceHash = initialReplaceHash;

  // Deep links to Setup while a gateway is connected land on Home instead.
  if (route === 'onboarding' && connection === 'connected') {
    route = 'home';
    replaceHash = '#home';
  }

  const closeCopilotOverlay =
    devCaptureMode ||
    !shouldShowCopilotOverlayTrigger({
      workspaceAccess: 'farm',
      route,
      devCaptureMode,
      copilotOverlayEnabled: featureFlags.copilotOverlay,
    });

  return {
    route,
    slotParam: '',
    configParam: '',
    ...(closeCopilotOverlay ? { closeCopilotOverlay: true } : {}),
    ...(replaceHash ? { replaceHash } : {}),
  };
}

/** The hash an alias is rewritten to, so one view has one address; nothing for any other route. */
function shellAliasTarget(
  rawPath: string,
  hash: string,
  selection: URLSearchParams,
): string | undefined {
  if (hash === 'terminal') {
    const inventory = isRunInventoryView(selection);
    if (inventory && rawPath !== 'sessions') return runInventoryHash(selection);
    const named = nameWorkbenchFacet(selection);
    if (named !== selection) return buildHash(rawPath, named);
  }
  return isCanonicalizedShellAlias(rawPath) ? buildHash(hash, selection) : undefined;
}

/** Slot View once showed recipe evidence; those addresses open the same evidence in the run. */
export function resolveShellHashState(input: ResolveShellHashInput): ParsedShellHashResult {
  const { currentHash } = input;
  if (input.access !== 'farm' || !currentHash.startsWith('#slot/')) return resolveShellRoute(input);
  const replaceHash = normalizeViewAliasRoute(currentHash);
  if (replaceHash === currentHash) return resolveShellRoute(input);
  return { ...resolveShellRoute({ ...input, currentHash: replaceHash }), replaceHash };
}

function resolveShellRoute(input: ResolveShellHashInput): ParsedShellHashResult {
  const { currentHash, access, connection, featureFlags } = input;
  const runsAlias = currentHash.replace('#', '').split('?')[0] === 'runs';
  const selection = hashParams(runsAlias ? runInventoryHash(hashParams(currentHash)) : currentHash);
  const base: ParsedShellHashResult = {
    decisionGateParam: selection.get('gate') ?? '',
    nativeSessionParam: selection.get('sessionId') ?? '',
    nativeNodeParam: selection.get('executionNodeId') ?? '',
  };

  if (access !== 'farm') {
    return resolveNonFarmHashState(base, currentHash, access, selection);
  }

  const defaultRoute = input.defaultRoute;
  // A page that keeps its open drawer in the address needs its own route there.
  const replaceHash =
    isEmptyHash(currentHash) && (defaultRoute === 'copilot' || defaultRoute === 'home')
      ? buildHash(defaultRoute, selection)
      : undefined;
  const raw = (replaceHash ?? currentHash).replace('#', '') || defaultRoute;
  const rawPath = raw.split('?')[0] ?? '';
  const hash = normalizeShellHashPath(rawPath);
  // Shell-only aliases are rewritten to their canonical route so Copy link and Desktop/Companion
  // deep links only ever carry routes from the shared view-link contract.
  const aliasReplaceHash = shellAliasTarget(rawPath, hash, selection);
  const devCaptureMode = isDevCaptureHash(raw);
  const terminalFields: Partial<ParsedShellHashResult> = {
    terminalRunParam:
      hash === 'terminal' && !isRunInventoryView(selection) ? (selection.get('run') ?? '') : '',
    terminalLaunchParam:
      hash === 'terminal' && selection.get('view') === 'new' ? selection.toString() : '',
    devCaptureMode,
    ...(devCaptureMode || !featureFlags.copilotOverlay ? { closeCopilotOverlay: true } : {}),
    ...((aliasReplaceHash ?? replaceHash) ? { replaceHash: aliasReplaceHash ?? replaceHash } : {}),
  };

  if (!isShellRouteEnabled(hash, featureFlags)) {
    return {
      ...base,
      ...terminalFields,
      route: 'fleet',
      slotParam: '',
      configParam: '',
      replaceHash: '#fleet',
    };
  }

  const prefixed = parsePrefixedShellRoute(hash, raw, selection);
  if (prefixed) {
    return { ...base, ...terminalFields, ...prefixed };
  }

  return {
    ...base,
    ...terminalFields,
    ...resolveDirectFarmRoute(
      hash,
      connection,
      featureFlags,
      devCaptureMode,
      aliasReplaceHash ?? replaceHash,
    ),
  };
}

export function applyOnboardingConnectionInput(
  rawInput: string,
): { ok: true } | { ok: false; error: string } {
  const raw = rawInput.trim();
  if (!raw) {
    return { ok: false, error: 'Paste a connect URL or gateway URL first.' };
  }

  const hashIndex = raw.indexOf('#');
  if (raw.startsWith('#') || hashIndex >= 0) {
    const hash = raw.startsWith('#') ? raw : raw.slice(hashIndex);
    if (!hash.includes('connect=')) {
      return {
        ok: false,
        error: 'Connect URLs must include a #connect= or #doctor?connect= fragment.',
      };
    }
    navigateHash(hash.startsWith('#doctor') ? hash : `#doctor?${hash.slice(1)}`);
    reloadWindow();
    return { ok: true };
  }

  try {
    const normalized = normalizeGatewayWebSocketUrl(raw);
    if (!storeOnboardingGatewayUrl(normalized)) {
      return { ok: false, error: 'Unable to save gateway URL in browser storage.' };
    }
    navigateHash('doctor');
    reloadWindow();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid gateway URL.' };
  }
}
