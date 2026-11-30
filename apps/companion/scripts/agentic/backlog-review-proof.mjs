#!/usr/bin/env node
// Native proof for Companion backlog review rounds (ADR-058): a private fixture gateway holds a
// pre-migration backlog item whose review round still asks for full-live. The recipe drives the
// Companion UI; these phases only own the fixture gateway and read its persisted state.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import WebSocket from 'ws';

import { testGatewayIdentity } from '../../../../scripts/lib/test-gateway-identity.mjs';

import { openSimulatorDevClient } from './simulator-dev-client.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const proofDir = path.join(root, 'temp/companion-backlog-review-proof');
const statePath = path.join(proofDir, 'state.json');
const seededId = 'saved-review-sequence-item';
const createdTitle = 'Companion static review round';

export function sanitizeGatewayOrigin(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'ws:' &&
      parsed.protocol !== 'wss:' &&
      parsed.protocol !== 'http:' &&
      parsed.protocol !== 'https:'
    ) {
      return '<invalid-url>';
    }
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '<invalid-url>';
  }
}

export function normalizeGatewayOriginCompat(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  // Reject backslash-delimited authorities so ambiguous URLs cannot smuggle path/credential bytes
  // past the in-app Hermes parser.
  const match = trimmed.match(
    /^(wss?|https?):\/\/(?:[^/?#@\\]*@)?(\[[0-9a-fA-F:]+\]|[^/?#@:\\]+)(?::(\d+))?(?:[/?#]|$)/iu,
  );
  if (!match) return '<invalid-url>';
  const protocol = `${match[1].toLowerCase()}:`;
  const host = match[2].toLowerCase();
  const port = match[3] ?? '';
  const isDefaultPort =
    ((protocol === 'ws:' || protocol === 'http:') && port === '80') ||
    ((protocol === 'wss:' || protocol === 'https:') && port === '443');
  return `${protocol}//${host}${port && !isDefaultPort ? `:${port}` : ''}`;
}

export function extractSimulatorUdidFromUri(uri) {
  if (typeof uri !== 'string') return null;
  const match = uri.match(
    /\/CoreSimulator\/Devices\/([0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12})\//iu,
  );
  return match ? match[1].toUpperCase() : null;
}

const SAFE_DIAGNOSTIC_PATTERNS = [
  [
    /Metro CDP sent a malformed protocol frame/iu,
    () => 'Metro CDP sent a malformed protocol frame',
  ],
  [/Metro CDP closed \((\d+)\)/iu, (match) => `Metro CDP closed (${match[1]})`],
  [/Metro CDP handshake timed out/iu, () => 'Metro CDP handshake timed out'],
  [
    /Metro CDP (Runtime\.(?:enable|evaluate|callFunctionOn)) timed out/iu,
    (match) => `Metro CDP ${match[1]} timed out`,
  ],
  [
    /Metro CDP did not retain the evaluation observer/iu,
    () => 'Metro CDP did not retain the evaluation observer',
  ],
  [/Unexpected server response:\s*(\d{3})/iu, (match) => `Unexpected server response: ${match[1]}`],
  [
    /Metro \/json\/list failed with HTTP (\d{3})/iu,
    (match) => `Metro /json/list failed with HTTP ${match[1]}`,
  ],
  [
    /Metro \/json\/list returned malformed JSON/iu,
    () => 'Metro /json/list returned malformed JSON',
  ],
  [/Execution context was destroyed/iu, () => 'Execution context was destroyed'],
  [/Property '__r' doesn't exist|__r is not defined/iu, () => "Property '__r' doesn't exist"],
  [/No React Native CDP target/iu, () => 'No React Native CDP target'],
  [/Method not found/iu, () => 'Method not found'],
  [/Baseline readiness deadline exceeded/iu, () => 'Baseline readiness deadline exceeded'],
  [/No local Metro listener found/iu, () => 'No local Metro listener found yet'],
  [/temporarily connected/iu, () => 'Unexpected local client temporarily connected to slot Metro'],
  [/is not connected to .* yet/iu, () => 'Leased simulator is not connected to slot Metro yet'],
  [/is not running .* yet/iu, () => 'Leased simulator is not running app yet'],
  [/Gateway identity changed/iu, () => 'Gateway identity changed'],
  [/Gateway is unreachable/iu, () => 'Gateway is unreachable'],
  [/not connected|disconnected/iu, () => 'Gateway client not connected'],
  [/\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENOTFOUND)\b/u, (match) => match[1]],
  [/\bfetch failed\b/iu, () => 'fetch failed'],
  [/\btimed out\b|\btimeout\b|\bAbortError\b/iu, () => 'Operation timed out'],
  [/\bSyntaxError\b/u, () => 'SyntaxError (raw output redacted)'],
];

export function sanitizeDiagnosticText(text) {
  if (typeof text !== 'string') return '';
  const collapsed = text.replace(/\s+/gu, ' ').trim();
  if (!collapsed) return '';
  if (/\b(?:wss?|https?):\/\//iu.test(collapsed)) {
    const match = collapsed.match(/\b(?:wss?|https?):\/\/[^\s<>]+/iu);
    const origin = match ? sanitizeGatewayOrigin(match[0].replace(/['"`.,;:!?)]+$/u, '')) : null;
    return origin && origin !== '<invalid-url>'
      ? `CDP diagnostic referencing ${origin} (raw output redacted)`
      : 'CDP diagnostic containing URL (raw output redacted)';
  }
  for (const [pattern, format] of SAFE_DIAGNOSTIC_PATTERNS) {
    const match = collapsed.match(pattern);
    if (match) return format(match);
  }
  return 'CDP/RPC diagnostic error (raw output redacted)';
}

export const GATEWAY_URL_MISMATCH_REFUSAL_CODE = 'ERR_GATEWAY_URL_MISMATCH_REFUSAL';

export function assertExpectedGatewayUrlField(actualUrl, expectedUrl) {
  const normalizedActual = typeof actualUrl === 'string' ? actualUrl.trim() : '';
  const actualOrigin = sanitizeGatewayOrigin(normalizedActual);
  const expectedOrigin = sanitizeGatewayOrigin(expectedUrl) ?? expectedUrl;
  const hasExtraComponents =
    normalizedActual !== expectedUrl && actualOrigin !== null && actualOrigin === expectedOrigin;
  if (normalizedActual !== expectedUrl) {
    const err = new Error(
      `[${GATEWAY_URL_MISMATCH_REFUSAL_CODE}] Refusing to fill fixture token: gateway URL field did not match ${expectedOrigin} (observed origin: ${actualOrigin ?? '<empty>'}${hasExtraComponents ? ', with extra credentials/path/query' : ''}).`,
    );
    err.code = GATEWAY_URL_MISMATCH_REFUSAL_CODE;
    throw err;
  }
}

export async function assertObservedGatewayUrlMatches(device, selection, expectedUrl) {
  const screen = await device.capture.snapshot({ ...selection, raw: true, depth: 40 });
  const urlNode = screen.nodes?.find((node) => node.identifier === 'companion-native-profile-url');
  assert(
    urlNode,
    'Expected companion-native-profile-url to be observable in UI snapshot before filling token.',
  );
  const actualUrl = String(urlNode.value ?? urlNode.label ?? '').trim();
  assertExpectedGatewayUrlField(actualUrl, expectedUrl);
  return screen;
}

export function assertWrongUrlRefusalError(error) {
  const raw = `${error?.stderr ?? ''}\n${error?.message ?? ''}`;
  const hasRefusalCode =
    error?.code === GATEWAY_URL_MISMATCH_REFUSAL_CODE ||
    raw.includes(`[${GATEWAY_URL_MISMATCH_REFUSAL_CODE}]`);
  if (!hasRefusalCode) {
    const sanitized = sanitizeDiagnosticText(raw);
    assert.fail(
      `Expected fill-token URL mismatch refusal (${GATEWAY_URL_MISMATCH_REFUSAL_CODE}), got: ${sanitized}`,
    );
  }
}

function cdpLogicalDeviceKey(entry) {
  if (
    typeof entry?.reactNative?.logicalDeviceId === 'string' &&
    entry.reactNative.logicalDeviceId
  ) {
    return entry.reactNative.logicalDeviceId;
  }
  const id = typeof entry?.id === 'string' ? entry.id : '';
  const lastDash = id.lastIndexOf('-');
  return lastDash > 0 ? id.slice(0, lastDash) : id;
}

function cdpPageNumber(entry) {
  const id = typeof entry?.id === 'string' ? entry.id : '';
  const tail = id.split('-').pop() ?? '0';
  const parsed = Number.parseInt(tail, 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

function pickRuntimeTargetForDevice(deviceTargets) {
  const runtimeCandidates = deviceTargets.filter(
    (entry) =>
      /react|hermes/iu.test(entry.title ?? '') ||
      /bridgeless|hermes/iu.test(entry.description ?? ''),
  );
  const pool = runtimeCandidates.length > 0 ? runtimeCandidates : deviceTargets;
  return [...pool].sort((a, b) => cdpPageNumber(b) - cdpPageNumber(a))[0];
}

export function selectLeasedCdpCandidates(
  targets,
  {
    bundleId,
    platform,
    expectedDeviceName,
    explicitTargetId,
    explicitAndroidDevice,
    matchAllBundleTargetsForUdid = false,
  },
) {
  if (!Array.isArray(targets)) {
    throw new Error('Metro /json/list did not return a JSON array of targets.');
  }
  const usable = targets.filter(
    (entry) =>
      entry &&
      typeof entry.id === 'string' &&
      entry.id.length > 0 &&
      typeof entry.webSocketDebuggerUrl === 'string' &&
      entry.webSocketDebuggerUrl.length > 0,
  );
  if (explicitTargetId) {
    const found = usable.find((entry) => entry.id === explicitTargetId);
    if (!found) return [];
    if (bundleId && found.appId !== bundleId) {
      throw new Error(
        `Explicit FARMSLOT_CDP_TARGET_ID ${explicitTargetId} belongs to app ${String(found.appId ?? '<unknown>')}, expected ${bundleId}.`,
      );
    }
    return [found];
  }
  const candidates = usable.filter((entry) => {
    if (bundleId && entry.appId !== bundleId) return false;
    if (matchAllBundleTargetsForUdid) return true;
    const deviceName = typeof entry.deviceName === 'string' ? entry.deviceName.trim() : '';
    if (platform === 'android') {
      if (explicitAndroidDevice) return deviceName === explicitAndroidDevice;
      return deviceName === expectedDeviceName || deviceName.startsWith(`${expectedDeviceName} - `);
    }
    return deviceName === expectedDeviceName;
  });
  if (candidates.length === 0) return [];
  const byDevice = new Map();
  for (const entry of candidates) {
    const key = cdpLogicalDeviceKey(entry);
    const list = byDevice.get(key) ?? [];
    list.push(entry);
    byDevice.set(key, list);
  }
  const perDevice = Array.from(byDevice.values(), pickRuntimeTargetForDevice);
  if (matchAllBundleTargetsForUdid && expectedDeviceName) {
    // Probe name-matching devices first, without dropping targets whose UIDevice.name differs.
    perDevice.sort((a, b) => {
      const aMatches = (a.deviceName ?? '').trim() === expectedDeviceName ? 0 : 1;
      const bMatches = (b.deviceName ?? '').trim() === expectedDeviceName ? 0 : 1;
      return aMatches - bMatches;
    });
  }
  return perDevice;
}

export function selectLeasedCdpTarget(targets, opts) {
  const candidates = selectLeasedCdpCandidates(targets, opts);
  if (candidates.length === 0) return null;
  if (candidates.length > 1) {
    throw new Error(
      `Ambiguous Metro CDP targets for ${opts.expectedDeviceName} (${opts.bundleId}): matched ${candidates.length} devices. Disconnect extra clients or set FARMSLOT_CDP_TARGET_ID.`,
    );
  }
  return candidates[0];
}

export function isRecoverableCdpError(error) {
  if (!error || typeof error !== 'object') return false;
  if (error instanceof SyntaxError) return false;
  if (error.cdpTransient === true) return true;
  if (error.status === 2) return true;
  if (error.code === 'ETIMEDOUT' || error.killed === true) return true;
  const details = `${error.stderr ?? ''}\n${error.message ?? ''}`;
  return /No React Native CDP target|Metro CDP closed|Metro CDP list failed: HTTP (?:429|5\d\d)\b|Unexpected server response: (?:429|5\d\d)\b|Metro CDP .* timed out|ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|Execution context was destroyed|Property '__r' doesn't exist|__r is not defined|Cannot read propert/iu.test(
    details,
  );
}

export function assertWrongUrlRefusalSnapshot(screen, { expectedWrongUrl, token }) {
  const nodes = Array.isArray(screen?.nodes) ? screen.nodes : [];
  const urlNode = nodes.find((node) => node?.identifier === 'companion-native-profile-url');
  assert(
    urlNode,
    'Expected companion-native-profile-url to be observable in UI snapshot during wrong-URL refusal proof.',
  );
  const actualWrongUrl = String(urlNode.value ?? urlNode.label ?? '').trim();
  assert.ok(
    actualWrongUrl === expectedWrongUrl,
    `Expected mismatched URL field ${expectedWrongUrl} to be observable (observed origin: ${sanitizeGatewayOrigin(actualWrongUrl) ?? '<empty>'}).`,
  );
  const secretNode = nodes.find((node) => node?.identifier === 'companion-native-profile-secret');
  assert(
    secretNode,
    'Expected companion-native-profile-secret to be observable in UI snapshot during wrong-URL refusal proof.',
  );
  // On iOS Simulator, agent-device snapshotValueText omits `value` when a native text/secure field
  // is empty. Accept omitted/null or a string value, and reject non-string types or populated tokens.
  assert.ok(
    secretNode.value === undefined ||
      secretNode.value === null ||
      typeof secretNode.value === 'string',
    'Expected companion-native-profile-secret value to be omitted or a string during wrong-URL refusal proof.',
  );
  const secretValue = typeof secretNode.value === 'string' ? secretNode.value.trim() : '';
  assert.equal(
    secretValue.includes(token),
    false,
    'Credential field must not receive the fixture token on a URL mismatch.',
  );
  assert.ok(
    secretValue === '' ||
      (typeof secretNode.placeholder === 'string' && secretValue === secretNode.placeholder.trim()),
    'Credential field must remain empty after a URL mismatch refusal.',
  );
}

export function isRecoverableConnectionProofRpcError(message) {
  if (typeof message !== 'string' || !message.trim()) return false;
  return /\b(?:not connected|disconnected|unreachable|socket closed|connection closed|timed out|timeout|reconnecting|connecting|ECONNRESET|ECONNREFUSED|ETIMEDOUT|aborted)\b|Gateway identity changed/iu.test(
    message,
  );
}

export function assertNoFatalConnectionProbeError(parsed) {
  if (parsed?.storageError) {
    throw new Error(
      `Companion profile storage read failed while connected: ${sanitizeDiagnosticText(String(parsed.storageError))}`,
    );
  }
  if (parsed?.rpcError && !isRecoverableConnectionProofRpcError(String(parsed.rpcError))) {
    throw new Error(
      `Companion fixture backlog.list RPC failed permanently while connected: ${sanitizeDiagnosticText(String(parsed.rpcError))}`,
    );
  }
}

export function isFreshConnectedSnapshot(
  snapshot,
  {
    expectedOrigin,
    priorProfileId,
    priorProfileIds,
    priorConnectionGeneration,
    expectedSimulatorUdid,
  },
) {
  if (!snapshot || typeof snapshot !== 'object') return false;
  const knownPriorIds = Array.isArray(priorProfileIds) ? priorProfileIds : [];
  const profileCreated =
    typeof snapshot.activeProfileId === 'string' &&
    snapshot.activeProfileId.length > 0 &&
    snapshot.activeProfileId !== priorProfileId &&
    !knownPriorIds.includes(snapshot.activeProfileId) &&
    snapshot.profilePersisted === true;
  const generationAdvanced =
    Number.isSafeInteger(snapshot.connectionGeneration) &&
    Number.isSafeInteger(priorConnectionGeneration) &&
    snapshot.connectionGeneration > priorConnectionGeneration;
  const simulatorMatches =
    !expectedSimulatorUdid ||
    (typeof snapshot.simulatorUdid === 'string' &&
      snapshot.simulatorUdid.toUpperCase() === expectedSimulatorUdid.toUpperCase());
  return (
    snapshot.status === 'connected' &&
    snapshot.connectionState === 'connected' &&
    snapshot.gatewayOrigin === expectedOrigin &&
    snapshot.clientGatewayOrigin === expectedOrigin &&
    profileCreated &&
    generationAdvanced &&
    simulatorMatches &&
    snapshot.fixtureItemFound === true
  );
}

export function resolveSlotMetroOrigin(env = process.env, { explicitTargetId } = {}) {
  const explicitOrigin = env.FARMSLOT_METRO_ORIGIN?.trim().replace(/\/$/u, '');
  const metroPort = env.METRO_PORT?.trim();
  assert(
    /^[1-9]\d*$/u.test(metroPort ?? ''),
    'METRO_PORT must come from the Farmslot slot/worktree port configuration.',
  );
  const parsePureOrigin = (raw, message) => {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error(message);
    }
    const isOriginOnly =
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      !parsed.username &&
      !parsed.password &&
      (parsed.pathname === '' || parsed.pathname === '/') &&
      !parsed.search &&
      !parsed.hash;
    assert(isOriginOnly, message);
    return parsed;
  };
  if (explicitTargetId && explicitOrigin) {
    const parsed = parsePureOrigin(
      explicitOrigin,
      'FARMSLOT_METRO_ORIGIN must be a bare http(s) origin without credentials, path, query, or fragment.',
    );
    return parsed.origin;
  }
  if (explicitOrigin) {
    const parsed = parsePureOrigin(
      explicitOrigin,
      `FARMSLOT_METRO_ORIGIN must be a bare loopback http origin matching METRO_PORT (${metroPort}) without credentials, path, query, or fragment.`,
    );
    const effectivePort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    assert(
      parsed.protocol === 'http:' &&
        isLoopbackMetroOrigin(explicitOrigin) &&
        effectivePort === metroPort,
      `Refusing FARMSLOT_METRO_ORIGIN ${sanitizeGatewayOrigin(explicitOrigin) ?? '<invalid-url>'}: it does not match the slot's loopback METRO_PORT (${metroPort}). Use the slot-configured Metro or set FARMSLOT_CDP_TARGET_ID.`,
    );
    return `http://${parsed.hostname}:${metroPort}`;
  }
  return `http://127.0.0.1:${metroPort}`;
}

const SIMULATOR_UDID_RE = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/iu;

export function resolveSimulatorUdid(selector, simctlDevices = null) {
  const trimmed = typeof selector === 'string' ? selector.trim() : '';
  if (!trimmed) return null;
  if (SIMULATOR_UDID_RE.test(trimmed)) return trimmed.toUpperCase();
  const parsed =
    simctlDevices ??
    JSON.parse(
      execFileSync('xcrun', ['simctl', 'list', 'devices', '-j'], {
        encoding: 'utf8',
        timeout: 5000,
      }),
    );
  const matches = [];
  for (const list of Object.values(parsed?.devices ?? {})) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (item?.isAvailable === false) continue;
      if (
        typeof item?.name === 'string' &&
        item.name.trim() === trimmed &&
        typeof item?.udid === 'string'
      ) {
        matches.push(item);
      }
    }
  }
  const booted = matches.filter((item) => item.state === 'Booted');
  const chosen = booted.length === 1 ? booted : matches;
  if (chosen.length === 1) return chosen[0].udid.toUpperCase();
  if (chosen.length > 1) {
    throw new Error(
      `Simulator selector "${trimmed}" matched ${chosen.length} simulators; set IOS_SIMULATOR to the leased simulator UDID.`,
    );
  }
  throw new Error(`Could not resolve simulator "${trimmed}" to a CoreSimulator UDID via simctl.`);
}

function resolveSimulatorName(udid) {
  if (!udid) return null;
  const raw = execFileSync('xcrun', ['simctl', 'list', 'devices', '-j'], {
    encoding: 'utf8',
    timeout: 5000,
  });
  const parsed = JSON.parse(raw);
  for (const list of Object.values(parsed.devices ?? {})) {
    if (!Array.isArray(list)) continue;
    const found = list.find((item) => item?.udid === udid);
    if (typeof found?.name === 'string' && found.name.trim()) return found.name.trim();
  }
  return null;
}

export async function readMetroJsonListResponse(response) {
  try {
    return await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new SyntaxError('Metro /json/list returned malformed JSON (response body redacted).');
    }
    const wrapped = new Error(
      `Metro /json/list body read interrupted: ${sanitizeDiagnosticText(error?.message ?? String(error))}`,
    );
    wrapped.cdpTransient = true;
    throw wrapped;
  }
}

async function listLeasedCdpCandidates(opts, remainingMs) {
  const origin =
    opts?.metroOrigin ??
    resolveSlotMetroOrigin(process.env, { explicitTargetId: opts?.explicitTargetId });
  let response;
  try {
    response = await fetch(`${origin}/json/list`, {
      signal: AbortSignal.timeout(capCdpAttemptTimeoutMs(remainingMs, 5_000)),
    });
  } catch (error) {
    const wrapped = new Error(
      `Metro /json/list unreachable: ${sanitizeDiagnosticText(error?.message ?? String(error))}`,
    );
    wrapped.cdpTransient = true;
    throw wrapped;
  }
  if (!response.ok) {
    const err = new Error(`Metro /json/list failed with HTTP ${response.status}`);
    if (response.status >= 500 || response.status === 429) err.cdpTransient = true;
    throw err;
  }
  const targets = await readMetroJsonListResponse(response);
  return { origin, targets, candidates: selectLeasedCdpCandidates(targets, opts) };
}

export function isLoopbackMetroOrigin(origin) {
  try {
    const parsed = new URL(origin);
    return (
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '[::1]'
    );
  } catch {
    return false;
  }
}

export function evaluateBaselineProbe(
  parsedBaseline,
  expectedSimulatorUdid,
  candidateId = 'unknown',
) {
  if (expectedSimulatorUdid) {
    const observedUdid =
      typeof parsedBaseline?.simulatorUdid === 'string'
        ? parsedBaseline.simulatorUdid.toUpperCase()
        : null;
    if (observedUdid === null) {
      return {
        ready: false,
        reason: 'Companion simulator container URI is not ready yet (simulatorUdid: null)',
      };
    }
    if (parsedBaseline?.matched === false || observedUdid !== expectedSimulatorUdid) {
      throw new Error(
        `Metro CDP target ${candidateId} belongs to simulator ${observedUdid}, expected leased simulator ${expectedSimulatorUdid}. Use a slot-isolated Metro or set FARMSLOT_CDP_TARGET_ID.`,
      );
    }
  }
  if (parsedBaseline?.initialized === true) {
    return { ready: true, reason: null };
  }
  return { ready: false, reason: 'Companion connection store is not initialized yet' };
}

export function assertMetroIsolatedWhileTerminated(targets, { bundleId, metroOrigin }) {
  const activeBundleTargets = (Array.isArray(targets) ? targets : []).filter(
    (entry) => entry?.appId === bundleId && entry?.webSocketDebuggerUrl,
  );
  if (activeBundleTargets.length > 0) {
    const devices = Array.from(new Set(activeBundleTargets.map(cdpLogicalDeviceKey)));
    throw new Error(
      `Metro origin ${sanitizeGatewayOrigin(metroOrigin) ?? '<invalid-url>'} still has ${devices.length} active ${bundleId} client(s) while the leased simulator is terminated (${devices.join(', ')}). Use a per-device isolated Metro or set FARMSLOT_CDP_TARGET_ID.`,
    );
  }
}

export function parseBundlePidsFromLaunchctlList(output, bundleId) {
  const pids = new Set();
  if (typeof output !== 'string' || !bundleId) return pids;
  const prefix = `UIKitApplication:${bundleId}`;
  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/u);
    if (parts.length < 3) continue;
    const [pidText, , label] = parts;
    if (!/^[1-9]\d*$/u.test(pidText)) continue;
    if (label === prefix || label.startsWith(`${prefix}[`) || label === bundleId) {
      pids.add(Number.parseInt(pidText, 10));
    }
  }
  return pids;
}

export function isBundleRunningInLaunchctlList(output, bundleId) {
  return parseBundlePidsFromLaunchctlList(output, bundleId).size > 0;
}

function parseEndpointHostAndPort(endpoint) {
  if (typeof endpoint !== 'string') return null;
  const trimmed = endpoint.trim();
  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon <= 0 || lastColon === trimmed.length - 1) return null;
  return {
    host: trimmed.slice(0, lastColon).toLowerCase(),
    port: trimmed.slice(lastColon + 1),
  };
}

function isWildcardBindHost(host) {
  return host === '*' || host === '0.0.0.0' || host === '[::]' || host === '::';
}

function normalizeMetroHost(host) {
  if (typeof host !== 'string' || !host.trim()) return null;
  const lower = host.trim().toLowerCase();
  if (lower.startsWith('[') && lower.endsWith(']')) return lower;
  if (lower.includes(':')) return `[${lower}]`;
  return lower;
}

function listenerBindMatchesMetroHost(bindHost, metroHost) {
  if (!metroHost) return true;
  if (isWildcardBindHost(bindHost)) return true;
  const target = normalizeMetroHost(metroHost);
  const normalizedBind = normalizeMetroHost(bindHost);
  if (target === 'localhost') {
    return normalizedBind === '127.0.0.1' || normalizedBind === '[::1]';
  }
  return normalizedBind === target;
}

export function parseSlotMetroTcpSnapshot(output, metroPort, metroHost = null) {
  const listenerPids = new Set();
  const listenerBindsByPid = new Map();
  const records = [];
  if (typeof output !== 'string' || !metroPort) {
    return { listenerPids, clientPids: new Set(), unknownPeers: [] };
  }
  const targetPort = String(metroPort);
  let currentPid = null;
  let currentFd = null;
  let currentName = null;
  let currentState = null;
  const flush = () => {
    if (currentPid !== null && currentName !== null) {
      records.push({ pid: currentPid, name: currentName, state: currentState });
      if (currentState === 'LISTEN') {
        const parsed = parseEndpointHostAndPort(currentName);
        if (
          parsed &&
          parsed.port === targetPort &&
          listenerBindMatchesMetroHost(parsed.host, metroHost)
        ) {
          listenerPids.add(currentPid);
          let binds = listenerBindsByPid.get(currentPid);
          if (!binds) {
            binds = new Set();
            listenerBindsByPid.set(currentPid, binds);
          }
          binds.add(parsed.host);
        }
      }
    }
    currentFd = null;
    currentName = null;
    currentState = null;
  };
  for (const rawLine of output.split(/\r?\n/u)) {
    if (!rawLine) continue;
    const tag = rawLine[0];
    const value = rawLine.slice(1).trim();
    if (tag === 'p') {
      flush();
      currentPid = /^[1-9]\d*$/u.test(value) ? Number.parseInt(value, 10) : null;
    } else if (tag === 'f') {
      if (currentFd !== null) flush();
      currentFd = value;
    } else if (tag === 'n') {
      currentName = value;
    } else if (tag === 'T' && value.startsWith('ST=')) {
      currentState = value.slice(3);
    }
  }
  flush();

  // Pair every ESTABLISHED socket owned by THIS slot's Metro listener with its exact
  // reverse 4-tuple (clientLocal->metroLocal) owned by a local process on this host.
  // Connections to remote hosts or unrelated interface listeners on the same port do not
  // appear on listenerPids, while physical LAN devices and adb-forwarded Android emulators
  // connected to THIS listener DO appear.
  const localByReverseTuple = new Map();
  for (const rec of records) {
    if (listenerPids.has(rec.pid) || rec.state !== 'ESTABLISHED') continue;
    const arrowIdx = rec.name.indexOf('->');
    if (arrowIdx < 0) continue;
    const localEp = rec.name.slice(0, arrowIdx).trim();
    const remoteEp = rec.name.slice(arrowIdx + 2).trim();
    localByReverseTuple.set(`${remoteEp}->${localEp}`, rec.pid);
  }

  const clientPids = new Set();
  const unknownPeers = [];
  for (const rec of records) {
    if (!listenerPids.has(rec.pid) || rec.state !== 'ESTABLISHED') continue;
    const arrowIdx = rec.name.indexOf('->');
    if (arrowIdx < 0) continue;
    const localEp = rec.name.slice(0, arrowIdx).trim();
    const remoteEp = rec.name.slice(arrowIdx + 2).trim();
    const parsedLocal = parseEndpointHostAndPort(localEp);
    if (!parsedLocal || parsedLocal.port !== targetPort) continue;
    const matchedBinds = listenerBindsByPid.get(rec.pid);
    const hasWildcardBind =
      matchedBinds !== undefined && Array.from(matchedBinds).some(isWildcardBindHost);
    if (!hasWildcardBind && !listenerBindMatchesMetroHost(parsedLocal.host, metroHost)) {
      continue;
    }
    const matchedPid = localByReverseTuple.get(`${localEp}->${remoteEp}`);
    if (matchedPid !== undefined) {
      clientPids.add(matchedPid);
    } else {
      unknownPeers.push(remoteEp);
    }
  }
  return { listenerPids, clientPids, unknownPeers };
}

function inspectSlotMetroTcpClients(metroPort, timeoutMs, metroHost = null) {
  try {
    const output = execFileSync('lsof', ['-nP', '-a', `-iTCP:${String(metroPort)}`, '-F', 'pnT'], {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return parseSlotMetroTcpSnapshot(output, metroPort, metroHost);
  } catch (error) {
    if (error?.status === 1 && !String(error?.stderr ?? '').trim()) {
      return { listenerPids: new Set(), clientPids: new Set(), unknownPeers: [] };
    }
    throw error;
  }
}

export function assertOnlyLeasedSimulatorRunningApp({
  expectedSimulatorUdid,
  bundleId,
  metroOrigin = null,
  deadlineMs = null,
  now = Date.now,
  selfPid = process.pid,
  simctlBootedDevices = null,
  listLaunchctl = null,
  inspectMetroTcp = null,
  inspectPidCommand = null,
}) {
  if (!expectedSimulatorUdid) return;
  const normalizedExpected = expectedSimulatorUdid.toUpperCase();
  const nextTimeoutMs = () => {
    if (deadlineMs === null) return 5_000;
    const remaining = deadlineMs - now();
    if (remaining <= 0) {
      const err = new Error('Baseline readiness deadline exceeded during simulator verification.');
      err.cdpTransient = true;
      throw err;
    }
    return capCdpAttemptTimeoutMs(remaining, 5_000);
  };
  let metroPort = null;
  let metroHost = null;
  if (metroOrigin) {
    const parsedOrigin = new URL(metroOrigin);
    metroHost = parsedOrigin.hostname;
    metroPort = parsedOrigin.port || (parsedOrigin.protocol === 'https:' ? '443' : '80');
  }

  let tcpSnapshot = null;
  if (metroPort) {
    const timeoutMs = nextTimeoutMs();
    try {
      tcpSnapshot = inspectMetroTcp
        ? inspectMetroTcp(metroPort, timeoutMs, metroHost)
        : inspectSlotMetroTcpClients(metroPort, timeoutMs, metroHost);
    } catch (error) {
      if (error?.cdpTransient === true) throw error;
      throw new Error(
        `Refusing to attach to Metro CDP on ${sanitizeGatewayOrigin(metroOrigin) ?? '<invalid-url>'}: could not inspect TCP clients on port ${metroPort} (${sanitizeDiagnosticText(error?.message ?? String(error))}).`,
      );
    }
    if (tcpSnapshot.listenerPids.size === 0) {
      const err = new Error(
        `No local Metro listener found on port ${metroPort} yet; waiting before attaching to CDP.`,
      );
      err.cdpTransient = true;
      throw err;
    }
    if (tcpSnapshot.unknownPeers.length > 0) {
      throw new Error(
        `Refusing to attach to Metro CDP on ${sanitizeGatewayOrigin(metroOrigin) ?? '<invalid-url>'}: non-local or unverified peer(s) connected to this slot Metro (${tcpSnapshot.unknownPeers.length} peer(s)). Use a slot-isolated Metro or set FARMSLOT_CDP_TARGET_ID.`,
      );
    }
  }

  const parsed =
    simctlBootedDevices ??
    JSON.parse(
      execFileSync('xcrun', ['simctl', 'list', 'devices', 'booted', '-j'], {
        encoding: 'utf8',
        timeout: nextTimeoutMs(),
      }),
    );
  const booted = [];
  for (const list of Object.values(parsed?.devices ?? {})) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (item?.state === 'Booted' && typeof item?.udid === 'string') {
        booted.push({ ...item, udid: item.udid.toUpperCase() });
      }
    }
  }
  const readLaunchctl =
    listLaunchctl ??
    ((udid, timeoutMs) =>
      execFileSync('xcrun', ['simctl', 'spawn', udid, 'launchctl', 'list'], {
        encoding: 'utf8',
        timeout: timeoutMs,
      }));

  const leased = booted.find((item) => item.udid === normalizedExpected);
  if (!leased) {
    throw new Error(
      `Refusing to attach to Metro CDP: leased simulator ${normalizedExpected} is not booted.`,
    );
  }
  const leasedTimeoutMs = nextTimeoutMs();
  let leasedOutput;
  try {
    leasedOutput = readLaunchctl(normalizedExpected, leasedTimeoutMs);
  } catch (error) {
    const err = new Error(
      `Could not inspect leased simulator ${normalizedExpected} launchctl state: ${sanitizeDiagnosticText(error?.message ?? String(error))}`,
    );
    err.cdpTransient = true;
    throw err;
  }
  const leasedPids = parseBundlePidsFromLaunchctlList(leasedOutput, bundleId);
  if (leasedPids.size === 0) {
    const err = new Error(
      `Leased simulator ${normalizedExpected} is not running ${bundleId} yet; refusing to attach to Metro CDP.`,
    );
    err.cdpTransient = true;
    throw err;
  }

  if (tcpSnapshot !== null) {
    // Every established TCP client connected to THIS slot's Metro listener must be either
    // our leased simulator's bundle process or this proof process itself before attaching.
    // Classify unexpected local PIDs so a foreign simulator running bundleId or adb
    // fails fatally immediately, while a transient local HTTP request (such as a /status
    // health check caught mid-snapshot) retries instead of aborting a healthy isolated Metro.
    const unexpectedLocalPids = Array.from(tcpSnapshot.clientPids).filter(
      (pid) => pid !== selfPid && !leasedPids.has(pid),
    );
    if (unexpectedLocalPids.length > 0) {
      const unexpectedSet = new Set(unexpectedLocalPids);
      for (const other of booted) {
        if (other.udid === normalizedExpected) continue;
        const timeoutMs = nextTimeoutMs();
        let output;
        try {
          output = readLaunchctl(other.udid, timeoutMs);
        } catch (error) {
          throw new Error(
            `Refusing to attach to Metro CDP on ${sanitizeGatewayOrigin(metroOrigin) ?? '<invalid-url>'}: could not verify whether foreign booted simulator ${other.udid} owns connected PID(s) (${sanitizeDiagnosticText(error?.message ?? String(error))}).`,
          );
        }
        const otherPids = parseBundlePidsFromLaunchctlList(output, bundleId);
        if (Array.from(otherPids).some((pid) => unexpectedSet.has(pid))) {
          throw new Error(
            `Refusing to attach to Metro CDP on ${sanitizeGatewayOrigin(metroOrigin) ?? '<invalid-url>'}: foreign booted simulator ${other.udid} is connected to this slot Metro for ${bundleId}. Disconnect the foreign simulator or set FARMSLOT_CDP_TARGET_ID.`,
          );
        }
      }
      const readPidCommand =
        inspectPidCommand ??
        ((pid, timeoutMs) =>
          execFileSync('ps', ['-o', 'comm=', '-p', String(pid)], {
            encoding: 'utf8',
            timeout: timeoutMs,
            stdio: ['ignore', 'pipe', 'pipe'],
          }).trim());
      for (const pid of unexpectedLocalPids) {
        let comm = '';
        try {
          comm = String(readPidCommand(pid, nextTimeoutMs()) ?? '').trim();
        } catch {
          // Process may have already exited (transient HTTP request finished).
          continue;
        }
        if (/(?:^|\/)adb$/iu.test(comm)) {
          throw new Error(
            `Refusing to attach to Metro CDP on ${sanitizeGatewayOrigin(metroOrigin) ?? '<invalid-url>'}: unexpected adb client PID (${pid}) connected to this slot Metro. Disconnect the Android bridge or set FARMSLOT_CDP_TARGET_ID.`,
          );
        }
      }
      const transientErr = new Error(
        `Unexpected local client PID(s) (${unexpectedLocalPids.join(', ')}) temporarily connected to ${sanitizeGatewayOrigin(metroOrigin) ?? 'slot Metro'}; retrying before attaching to CDP.`,
      );
      transientErr.cdpTransient = true;
      throw transientErr;
    }
    if (!Array.from(leasedPids).some((pid) => tcpSnapshot.clientPids.has(pid))) {
      const err = new Error(
        `Leased simulator ${normalizedExpected} is not connected to ${sanitizeGatewayOrigin(metroOrigin) ?? 'slot Metro'} yet; waiting before attaching to CDP.`,
      );
      err.cdpTransient = true;
      throw err;
    }
    return;
  }

  // Fallback when no metroOrigin was supplied: ensure no other booted simulator runs bundleId.
  for (const other of booted) {
    if (other.udid === normalizedExpected) continue;
    const timeoutMs = nextTimeoutMs();
    let output;
    try {
      output = readLaunchctl(other.udid, timeoutMs);
    } catch (error) {
      throw new Error(
        `Refusing to attach to Metro CDP: could not verify foreign booted simulator ${other.udid} (${sanitizeDiagnosticText(error?.message ?? String(error))}).`,
      );
    }
    if (parseBundlePidsFromLaunchctlList(output, bundleId).size > 0) {
      throw new Error(
        `Refusing to attach to Metro CDP: foreign booted simulator ${other.udid} is also running ${bundleId}.`,
      );
    }
  }
}

export function selectVerifiedCdpAttachCandidate({
  targets,
  candidates,
  listOrigin,
  bundleId,
  explicitTargetId,
  expectedSimulatorUdid,
  expectedDeviceName,
  relaunchLease,
}) {
  if (!explicitTargetId) {
    if (!isLoopbackMetroOrigin(listOrigin)) {
      throw new Error(
        `Refusing to attach to CDP on non-isolated Metro origin ${sanitizeGatewayOrigin(listOrigin) ?? '<invalid-url>'}; use a slot-isolated loopback Metro or set FARMSLOT_CDP_TARGET_ID.`,
      );
    }
    if (expectedSimulatorUdid) {
      const leaseUdid =
        typeof relaunchLease?.simulatorUdid === 'string'
          ? relaunchLease.simulatorUdid.toUpperCase()
          : null;
      const leaseOrigin =
        typeof relaunchLease?.metroOrigin === 'string' ? relaunchLease.metroOrigin : null;
      if (
        relaunchLease?.verifiedIsolated !== true ||
        leaseUdid !== expectedSimulatorUdid ||
        leaseOrigin !== listOrigin
      ) {
        throw new Error(
          `Refusing to attach to Metro CDP on ${sanitizeGatewayOrigin(listOrigin) ?? '<invalid-url>'} without a verified per-device isolation lease for ${expectedSimulatorUdid}; run relaunch-connect on a slot-isolated Metro or set FARMSLOT_CDP_TARGET_ID.`,
        );
      }
    }
    const allBundleDevices = new Set(
      (Array.isArray(targets) ? targets : [])
        .filter((entry) => entry?.appId === bundleId && entry?.webSocketDebuggerUrl)
        .map(cdpLogicalDeviceKey),
    );
    if (allBundleDevices.size > 1 || candidates.length > 1) {
      throw new Error(
        `Ambiguous Metro CDP targets for ${expectedDeviceName ?? expectedSimulatorUdid} (${bundleId}): found ${Math.max(allBundleDevices.size, candidates.length)} devices on Metro. Use a slot-isolated Metro or set FARMSLOT_CDP_TARGET_ID.`,
      );
    }
  }
  return candidates[0];
}

export const DEFAULT_CDP_ATTEMPT_TIMEOUT_MS = 5_000;

export function capCdpAttemptTimeoutMs(remainingMs, maxAttemptMs = DEFAULT_CDP_ATTEMPT_TIMEOUT_MS) {
  return Math.max(1, Math.min(remainingMs, maxAttemptMs));
}

export function assertValidatedCdpWebSocketUrl(wsUrl, metroOrigin) {
  assert(
    typeof wsUrl === 'string' && wsUrl.trim().length > 0,
    'Metro CDP target is missing webSocketDebuggerUrl.',
  );
  let parsedWs;
  let parsedOrigin;
  try {
    parsedWs = new URL(wsUrl.trim());
    parsedOrigin = new URL(metroOrigin);
  } catch {
    throw new Error(
      `Invalid Metro CDP debugger URL for origin ${sanitizeGatewayOrigin(metroOrigin) ?? '<invalid-url>'}.`,
    );
  }
  const expectedProtocol = parsedOrigin.protocol === 'https:' ? 'wss:' : 'ws:';
  assert(
    parsedWs.protocol === expectedProtocol &&
      !parsedWs.username &&
      !parsedWs.password &&
      parsedWs.host === parsedOrigin.host,
    `Refusing Metro CDP debugger URL ${sanitizeGatewayOrigin(wsUrl) ?? '<invalid-url>'}: it does not match validated Metro origin ${sanitizeGatewayOrigin(metroOrigin) ?? '<invalid-url>'}.`,
  );
  return parsedWs.toString();
}

export function resolveMetroCdpRequestOrigin(metroOrigin) {
  const parsed = new URL(metroOrigin);
  const scheme = parsed.protocol === 'https:' ? 'https:' : 'http:';
  const portPart = parsed.port ? `:${parsed.port}` : '';
  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1') {
    return `${scheme}//${host}${portPart}`;
  }
  // Metro's debugger WebSocket Origin allowlist accepts localhost/127.0.0.1,
  // not LAN IPs or IPv6 literals like [::1]. Keep the socket URL pinned to
  // metroOrigin's exact host and port, while presenting a localhost Origin.
  return `${scheme}//localhost${portPart}`;
}

export async function evalCdpWebSocket(
  webSocketDebuggerUrl,
  metroOrigin,
  expression,
  remainingMs,
  { maxAttemptMs = DEFAULT_CDP_ATTEMPT_TIMEOUT_MS } = {},
) {
  const validatedWsUrl = assertValidatedCdpWebSocketUrl(webSocketDebuggerUrl, metroOrigin);
  const requestOrigin = resolveMetroCdpRequestOrigin(metroOrigin);
  const timeoutMs = capCdpAttemptTimeoutMs(remainingMs, maxAttemptMs);
  const deadline = Date.now() + timeoutMs;
  const ws = new WebSocket(validatedWsUrl, {
    headers: { Origin: requestOrigin },
    handshakeTimeout: timeoutMs,
  });
  const pending = new Map();
  let nextId = 0;
  let fatalProtocolError = null;
  const failPending = (error) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };
  ws.on('error', (error) => failPending(fatalProtocolError ?? error));
  ws.on('close', (code, reason) =>
    failPending(fatalProtocolError ?? new Error(`Metro CDP closed (${code}): ${String(reason)}`)),
  );
  ws.on('message', (buf) => {
    let msg;
    try {
      msg = JSON.parse(String(buf));
    } catch {
      fatalProtocolError ??= new Error('Metro CDP sent a malformed protocol frame');
      failPending(fatalProtocolError);
      try {
        ws.terminate();
      } catch {
        // Ignore termination failures on malformed frames.
      }
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      fatalProtocolError ??= new Error('Metro CDP sent a malformed protocol frame');
      failPending(fatalProtocolError);
      try {
        ws.terminate();
      } catch {
        // Ignore termination failures on malformed frames.
      }
      return;
    }
    const entry = pending.get(msg.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(msg.id);
    if (msg.error) entry.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
    else entry.resolve(msg.result);
  });
  const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
      if (fatalProtocolError) {
        reject(fatalProtocolError);
        return;
      }
      const id = ++nextId;
      const timer = setTimeout(
        () => {
          pending.delete(id);
          reject(new Error(`Metro CDP ${method} timed out`));
        },
        Math.max(1, deadline - Date.now()),
      );
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const assertResult = (result) => {
    if (result?.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ??
          result.exceptionDetails.text ??
          'Runtime evaluation failed',
      );
    }
  };
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Metro CDP handshake timed out')),
        Math.max(1, deadline - Date.now()),
      );
      ws.once('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    await call('Runtime.enable');
    const trimmed = expression.trim();
    const statement =
      trimmed.includes('\n') || /\b(const|let|var|return|await|require\()\b/u.test(trimmed);
    const wrap = (body) => `(() => {
      const observation = { done: false };
      (${body}).then(
        value => { observation.value = value; observation.done = true; },
        error => { observation.error = String(error?.stack ?? error); observation.done = true; }
      );
      return observation;
    })()`;
    const result = await call('Runtime.evaluate', {
      expression: wrap(
        statement ? `(async () => { ${trimmed} })()` : `(async () => (${trimmed}))()`,
      ),
      returnByValue: false,
    });
    assertResult(result);
    const objectId = result.result?.objectId;
    if (!objectId) throw new Error('Metro CDP did not retain the evaluation observer');
    for (;;) {
      const observed = await call('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: 'function() { return this; }',
        returnByValue: true,
      });
      assertResult(observed);
      const state = observed.result?.value;
      if (state && typeof state === 'object' && state.done) {
        if (state.error !== undefined) throw new Error(state.error);
        return JSON.stringify(state.value ?? null);
      }
      if (Date.now() >= deadline) {
        throw new Error('Metro CDP Runtime.evaluate timed out waiting for promise');
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } catch (error) {
    const transient = !fatalProtocolError && isRecoverableCdpError(error);
    const sanitizedMessage = sanitizeDiagnosticText(String(error?.message ?? error));
    const sanitizedError = new Error(`CDP probe failed: ${sanitizedMessage}`);
    if (transient) sanitizedError.cdpTransient = true;
    throw sanitizedError;
  } finally {
    failPending(new Error('Metro CDP evaluation closed'));
    try {
      ws.terminate();
    } catch {
      // ignore close errors
    }
  }
}

export async function probeVerifiedCdpTarget({
  targets,
  candidates,
  listOrigin,
  metroOrigin = listOrigin,
  bundleId,
  explicitTargetId = undefined,
  expectedTargetId = undefined,
  expectedSimulatorUdid = null,
  expectedDeviceName = undefined,
  relaunchLease = null,
  expression,
  deadlineMs,
  maxAttemptMs = DEFAULT_CDP_ATTEMPT_TIMEOUT_MS,
  now = Date.now,
  assertOwnership = assertOnlyLeasedSimulatorRunningApp,
  evalWebSocket = evalCdpWebSocket,
}) {
  const candidate = selectVerifiedCdpAttachCandidate({
    targets,
    candidates,
    listOrigin,
    bundleId,
    explicitTargetId,
    expectedSimulatorUdid,
    expectedDeviceName,
    relaunchLease,
  });
  if (expectedTargetId !== undefined) {
    assert.equal(
      candidate.id,
      expectedTargetId,
      `Verified Metro CDP target ${candidate.id} changed from baseline target ${expectedTargetId}.`,
    );
  }
  if (!explicitTargetId && expectedSimulatorUdid) {
    assertOwnership({
      expectedSimulatorUdid,
      bundleId,
      metroOrigin: listOrigin,
      deadlineMs,
      now,
    });
  }
  const attachRemainingMs = deadlineMs - now();
  if (attachRemainingMs <= 0) {
    return { candidate, raw: null };
  }
  const raw = await evalWebSocket(
    candidate.webSocketDebuggerUrl,
    metroOrigin,
    expression,
    attachRemainingMs,
    { maxAttemptMs },
  );
  return { candidate, raw };
}

export function runCdpEval(
  cdpEval,
  targetId,
  expr,
  remainingMs,
  execFile = execFileSync,
  { metroOrigin, maxAttemptMs = DEFAULT_CDP_ATTEMPT_TIMEOUT_MS } = {},
) {
  try {
    return execFile(process.execPath, [cdpEval, expr], {
      cwd: path.join(root, 'apps/companion'),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: capCdpAttemptTimeoutMs(remainingMs, maxAttemptMs),
      env: {
        ...process.env,
        ...(metroOrigin ? { FARMSLOT_METRO_ORIGIN: metroOrigin } : {}),
        FARMSLOT_CDP_TARGET_ID: targetId,
      },
    }).trim();
  } catch (error) {
    // Classify transient CDP errors before redacting diagnostics so URL-bearing stderr
    // does not drop retry eligibility during readiness polling.
    const transient = isRecoverableCdpError(error);
    const sanitizedStderr = sanitizeDiagnosticText(String(error?.stderr ?? ''));
    const sanitizedMessage = sanitizeDiagnosticText(String(error?.message ?? error));
    const sanitizedError = new Error(
      sanitizedStderr
        ? `CDP probe failed (${error?.status ?? error?.code ?? 'error'}): ${sanitizedStderr}`
        : `CDP probe failed: ${sanitizedMessage}`,
    );
    if (transient) sanitizedError.cdpTransient = true;
    if (typeof error?.status === 'number') sanitizedError.status = error.status;
    if (typeof error?.code === 'string') sanitizedError.code = error.code;
    if (error?.killed === true) sanitizedError.killed = true;
    if (sanitizedStderr) sanitizedError.stderr = sanitizedStderr;
    throw sanitizedError;
  }
}

const readState = () => JSON.parse(fs.readFileSync(statePath, 'utf8'));
const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
};
const evidence = (name, value) =>
  writeJson(
    path.join(process.env.FARMSLOT_RECIPE_ARTIFACTS_DIR ?? proofDir, `${name}.json`),
    value,
  );

async function rpc(method, params = {}) {
  const state = readState();
  process.env.FARMSLOT_GATEWAY = `ws://127.0.0.1:${state.port}`;
  process.env.FARMSLOT_HOME = path.join(state.fixture, 'home');
  process.env.FARMSLOT_GATEWAY_PROFILE = 'proof';
  const { rpc: call } = await import(
    path.join(root, 'scripts/runner-validation/scenarios/native-worker-lifecycle.mjs')
  );
  return call(method, params);
}
const backlogItems = async () => (await rpc('backlog.list', {})).items;
const openUrl = (route) => {
  assert(process.env.IOS_SIMULATOR, 'Set IOS_SIMULATOR to the leased simulator');
  execFileSync('xcrun', [
    'simctl',
    'openurl',
    process.env.IOS_SIMULATOR,
    `farmslot-development://${route}`,
  ]);
};

async function runPhase(phase) {
  if (phase === 'setup') {
    assert(!fs.existsSync(statePath), `Run cleanup first; ${statePath} exists`);
    const fixture = path.join(proofDir, 'farm');
    const port = Number(process.env.COMPANION_PROOF_GATEWAY_PORT ?? 18791);
    execFileSync('git', ['clone', '--shared', '--no-checkout', root, fixture], { stdio: 'pipe' });
    for (const name of ['scripts', 'services', 'packages'])
      fs.symlinkSync(path.join(root, name), path.join(fixture, name));
    fs.writeFileSync(path.join(fixture, 'CLAUDE.md'), '# Companion backlog proof fixture\n');
    const token = testGatewayIdentity(path.join(fixture, 'home'), `ws://127.0.0.1:${port}`);
    const project = path.join(fixture, 'projects/companion-proof');
    for (const flow of ['dev', 'fix-bug']) {
      fs.mkdirSync(path.join(project, 'shared', flow), { recursive: true });
      fs.writeFileSync(
        path.join(project, 'shared', flow, 'shared.md'),
        `---\nplatforms: [cli]\n---\n\n# ${flow}\n\n- [ ] Perform the task.\n`,
      );
    }
    writeJson(path.join(project, 'project.json'), {
      name: 'companion-proof',
      default_branch: 'main',
      paths: { runtime_dir: '.agent', artifact_dir: '.task' },
      execution_templates: {
        sources: [{ id: 'workspace:shared', kind: 'workspace', root: { projectPath: 'shared' } }],
      },
    });
    fs.mkdirSync(path.join(fixture, 'pool'));
    const seededAt = new Date().toISOString();
    writeJson(path.join(fixture, '.backlog.json'), [
      {
        id: seededId,
        project: 'companion-proof',
        title: 'Saved review sequence',
        sourceKind: 'manual',
        sourceRef: 'MANUAL-901',
        flowType: 'fix-bug',
        status: 'ready',
        priority: 10,
        reviewSequence: [{ runner: 'codex', model: 'gpt-6.1-sol', effort: 'high', mode: 'cold' }],
        reviewSequenceContext: {
          reviewLineages: [
            {
              repository: 'validation/companion-proof',
              prNumber: 901,
              reviewId: 'proof-review-901',
            },
          ],
        },
        createdAt: seededAt,
        updatedAt: seededAt,
      },
    ]);
    const log = fs.openSync(path.join(proofDir, 'gateway.log'), 'a', 0o600);
    const gateway = spawn('yarn', ['workspace', '@farmslot/gateway', 'start'], {
      cwd: root,
      detached: true,
      stdio: ['ignore', log, log],
      env: {
        ...process.env,
        FARMSLOT_ROOT: fixture,
        FARMSLOT_HOME: path.join(fixture, 'home'),
        FARMSLOT_PROJECTS_DIR: path.join(fixture, 'projects'),
        FARMSLOT_POOL_DIR: path.join(fixture, 'pool'),
        FARMSLOT_RUNS_DIR: path.join(fixture, 'runs'),
        FARMSLOT_DISPATCH_QUEUE_FILE: path.join(fixture, 'queue.json'),
        FARMSLOT_BACKLOG_FILE: path.join(fixture, '.backlog.json'),
        GATEWAY_HOST: '127.0.0.1',
        GATEWAY_PORT: String(port),
        FARMSLOT_GATEWAY_PROFILE: 'proof',
        FARMSLOT_DISABLE_ORCHESTRATION: '1',
        FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
      },
    });
    gateway.unref();
    writeJson(statePath, { fixture, port, token, pid: gateway.pid });
    const deadline = Date.now() + 60000;
    let seeded;
    while (!seeded && Date.now() < deadline) {
      try {
        seeded = (await backlogItems()).find((item) => item.id === seededId);
      } catch (error) {
        // The owned gateway is still booting; any other failure repeats until the deadline.
        if (Date.now() + 1000 >= deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
    assert.equal(seeded?.reviewSequence?.[0]?.mode, 'cold');
    fs.writeFileSync(path.join(proofDir, 'token'), token, { mode: 0o600 });
    evidence('backlog-before', { seeded });
    console.log(JSON.stringify({ gateway: `ws://127.0.0.1:${port}`, seededId }));
  } else if (phase === 'relaunch' || phase === 'relaunch-connect') {
    // Start from a fresh app process so screens from an earlier step or attempt (an open manual
    // form, a still-mounted create sheet sharing test ids) cannot receive the next step's input.
    // The recipe waits for the tab bar before deep-linking. Relaunching reuses the installed dev client.
    if (phase === 'relaunch-connect') {
      const attemptDir =
        process.env.RECIPE_ARTIFACTS_DIR ?? process.env.FARMSLOT_RECIPE_ARTIFACTS_DIR ?? proofDir;
      fs.rmSync(path.join(attemptDir, 'connect-baseline.json'), { force: true });
      fs.rmSync(path.join(attemptDir, 'relaunch-lease.json'), { force: true });
    }
    assert(process.env.IOS_SIMULATOR, 'Set IOS_SIMULATOR to the leased simulator');
    const bundleId = process.env.BUNDLE_ID ?? 'net.siteed.farmslot.development';
    execFileSync('xcrun', ['simctl', 'terminate', process.env.IOS_SIMULATOR, bundleId]);
    if (phase === 'relaunch-connect' && !process.env.FARMSLOT_CDP_TARGET_ID?.trim()) {
      const attemptDir =
        process.env.RECIPE_ARTIFACTS_DIR ?? process.env.FARMSLOT_RECIPE_ARTIFACTS_DIR ?? proofDir;
      const metroOrigin = resolveSlotMetroOrigin(process.env);
      const drainDeadline = Date.now() + 3_000;
      let lastTargets = null;
      while (Date.now() < drainDeadline) {
        const remainingMs = drainDeadline - Date.now();
        if (remainingMs <= 0) break;
        try {
          const listed = await listLeasedCdpCandidates(
            { bundleId, platform: 'ios', matchAllBundleTargetsForUdid: true },
            remainingMs,
          );
          lastTargets = listed.targets;
          const activeBundleTargets = listed.targets.filter(
            (entry) => entry?.appId === bundleId && entry?.webSocketDebuggerUrl,
          );
          if (activeBundleTargets.length === 0) break;
        } catch (error) {
          if (!isRecoverableCdpError(error)) throw error;
        }
        const sleepMs = Math.min(250, Math.max(0, drainDeadline - Date.now()));
        if (sleepMs > 0) await new Promise((resolve) => setTimeout(resolve, sleepMs));
      }
      assert(
        Array.isArray(lastTargets),
        `Could not verify Metro isolation on ${sanitizeGatewayOrigin(metroOrigin) ?? '<invalid-url>'} while leased simulator ${process.env.IOS_SIMULATOR} was terminated; start the slot-isolated Metro or set FARMSLOT_CDP_TARGET_ID.`,
      );
      assertMetroIsolatedWhileTerminated(lastTargets, { bundleId, metroOrigin });
      const leasedSimulatorUdid = resolveSimulatorUdid(process.env.IOS_SIMULATOR);
      writeJson(path.join(attemptDir, 'relaunch-lease.json'), {
        verifiedIsolated: true,
        simulatorUdid: leasedSimulatorUdid,
        metroOrigin,
        verifiedAt: new Date().toISOString(),
      });
    }
    await openSimulatorDevClient(process.env.IOS_SIMULATOR, {
      waitForBridge: phase !== 'relaunch-connect',
    });
  } else if (phase === 'open-connection') {
    openUrl('/connection');
  } else if (phase === 'verify-refuses-wrong-url') {
    const state = readState();
    const portFlagIdx = process.argv.indexOf('--port');
    const requestedPort = portFlagIdx >= 0 ? Number(process.argv[portFlagIdx + 1]) : NaN;
    assert.equal(
      requestedPort,
      state.port,
      `verify-refuses-wrong-url port ${String(requestedPort)} does not match fixture port ${state.port}.`,
    );
    const tokenPath = path.join(proofDir, 'token');
    assert(fs.existsSync(tokenPath), `Missing ${tokenPath}; run setup first`);
    const token = fs.readFileSync(tokenPath, 'utf8').trim();
    assert(token.length > 0, `Empty token in ${tokenPath}`);
    let refused = false;
    try {
      execFileSync(
        process.execPath,
        [fileURLToPath(import.meta.url), 'fill-token', '--port', String(requestedPort)],
        {
          cwd: path.join(root, 'apps/companion'),
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 20_000,
        },
      );
    } catch (error) {
      refused = true;
      assertWrongUrlRefusalError(error);
    }
    assert.equal(refused, true, 'fill-token must refuse when gateway URL does not match fixture');
    const deviceId =
      process.env.IOS_SIMULATOR || process.env.ADB_SERIAL || process.env.ANDROID_SERIAL;
    const platform = process.env.PLATFORM || (process.env.IOS_SIMULATOR ? 'ios' : 'android');
    assert(
      deviceId,
      'verify-refuses-wrong-url requires IOS_SIMULATOR (or ADB_SERIAL/ANDROID_SERIAL).',
    );
    const deviceKey = deviceId.replace(/[^a-zA-Z0-9._-]/gu, '-');
    const stateDir =
      process.env.FARMSLOT_AGENT_DEVICE_STATE_DIR ??
      path.join(os.tmpdir(), 'farmslot-agent-device', deviceKey);
    const slot = process.env.FARMSLOT_SLOT_ID ?? path.basename(process.env.RUNTIME_DIR ?? 'local');
    const expectedPrefix = `farmslot-${slot}-`.replace(/[^a-zA-Z0-9._-]/gu, '-');
    const explicitSession = process.env.FARMSLOT_AGENT_DEVICE_SESSION?.trim();
    const { createAgentDeviceClient } = await import('agent-device');
    const device = createAgentDeviceClient({ stateDir });
    const allSessions = await device.sessions.list();
    const matching = allSessions.filter((session) => {
      const deviceMatches =
        session.device?.id === deviceId ||
        session.device?.ios?.udid === deviceId ||
        session.device?.name === deviceId;
      if (!deviceMatches) return false;
      if (explicitSession) return session.name === explicitSession;
      return session.name.startsWith(expectedPrefix);
    });
    assert.equal(matching.length, 1);
    const resolvedUdid =
      matching[0].device?.ios?.udid ??
      (/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/iu.test(deviceId)
        ? deviceId
        : undefined);
    const selection = {
      session: matching[0].name,
      platform,
      target: 'mobile',
      ...(platform === 'ios' && resolvedUdid ? { udid: resolvedUdid } : {}),
    };
    const screen = await device.capture.snapshot({ ...selection, raw: true, depth: 40 });
    assertWrongUrlRefusalSnapshot(screen, { expectedWrongUrl: 'ws://127.0.0.1:1', token });
    evidence('backlog-wrong-url-refused', { refused: true, secretFieldEmpty: true });
    console.log(JSON.stringify({ refused: true, secretFieldEmpty: true }));
  } else if (phase === 'fill-token') {
    const state = readState();
    const portFlagIdx = process.argv.indexOf('--port');
    const requestedPort = portFlagIdx >= 0 ? Number(process.argv[portFlagIdx + 1]) : NaN;
    assert.equal(
      requestedPort,
      state.port,
      `Refusing to submit fixture token to port ${String(requestedPort)}; fixture gateway is bound to port ${state.port}.`,
    );
    const tokenPath = path.join(proofDir, 'token');
    assert(fs.existsSync(tokenPath), `Missing ${tokenPath}; run setup first`);
    const token = fs.readFileSync(tokenPath, 'utf8').trim();
    assert(token.length > 0, `Empty token in ${tokenPath}`);
    const deviceId =
      process.env.IOS_SIMULATOR || process.env.ADB_SERIAL || process.env.ANDROID_SERIAL;
    const platform = process.env.PLATFORM || (process.env.IOS_SIMULATOR ? 'ios' : 'android');
    assert(deviceId, 'fill-token requires IOS_SIMULATOR (or ADB_SERIAL/ANDROID_SERIAL).');
    const deviceKey = deviceId.replace(/[^a-zA-Z0-9._-]/gu, '-');
    const stateDir =
      process.env.FARMSLOT_AGENT_DEVICE_STATE_DIR ??
      path.join(os.tmpdir(), 'farmslot-agent-device', deviceKey);
    const slot = process.env.FARMSLOT_SLOT_ID ?? path.basename(process.env.RUNTIME_DIR ?? 'local');
    const expectedPrefix = `farmslot-${slot}-`.replace(/[^a-zA-Z0-9._-]/gu, '-');
    const explicitSession = process.env.FARMSLOT_AGENT_DEVICE_SESSION?.trim();
    const { createAgentDeviceClient } = await import('agent-device');
    const device = createAgentDeviceClient({ stateDir });
    const allSessions = await device.sessions.list();
    const matching = allSessions.filter((session) => {
      const deviceMatches =
        session.device?.id === deviceId ||
        session.device?.ios?.udid === deviceId ||
        session.device?.name === deviceId;
      if (!deviceMatches) return false;
      if (explicitSession) return session.name === explicitSession;
      return session.name.startsWith(expectedPrefix);
    });
    assert.equal(
      matching.length,
      1,
      `Expected one runner-owned agent-device session matching ${deviceId} (${explicitSession ?? `${expectedPrefix}*`}) in ${stateDir}, found ${matching.length}.`,
    );
    const resolvedUdid =
      matching[0].device?.ios?.udid ??
      (/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/iu.test(deviceId)
        ? deviceId
        : undefined);
    const selection = {
      session: matching[0].name,
      platform,
      target: 'mobile',
      ...(platform === 'ios' && resolvedUdid ? { udid: resolvedUdid } : {}),
    };
    const expectedUrl = `ws://127.0.0.1:${state.port}`;
    // Fail fast on a wrong gateway URL before waiting on Metro CDP so wrong-URL refusal
    // never depends on Metro availability or spends 15s polling.
    await assertObservedGatewayUrlMatches(device, selection, expectedUrl);
    const bundleId = process.env.BUNDLE_ID ?? 'net.siteed.farmslot.development';
    const explicitTargetId = process.env.FARMSLOT_CDP_TARGET_ID?.trim() || undefined;
    const explicitAndroidDevice = process.env.ANDROID_DEVICE?.trim() || undefined;
    const expectedDeviceName =
      (platform === 'android'
        ? (explicitAndroidDevice ??
          process.env.ANDROID_TARGET_DEVICE_NAME?.trim() ??
          matching[0].device?.name?.trim())
        : matching[0].device?.name?.trim() || resolveSimulatorName(resolvedUdid)) || undefined;
    const expectedSimulatorUdid =
      platform === 'ios' && resolvedUdid ? resolvedUdid.toUpperCase() : null;
    assert(
      explicitTargetId || expectedSimulatorUdid || expectedDeviceName,
      `Could not resolve leased ${platform} device identity for ${deviceId}; set FARMSLOT_CDP_TARGET_ID or ANDROID_DEVICE.`,
    );
    const targetOptions = {
      bundleId,
      platform,
      expectedDeviceName,
      explicitTargetId,
      explicitAndroidDevice,
      matchAllBundleTargetsForUdid: Boolean(!explicitTargetId && expectedSimulatorUdid),
    };
    const baselineExpr = [
      'const modules = Array.from(__r.getModules().values());',
      "const fsLegacy = modules.find((m) => m.verboseName?.includes('expo-file-system/build/legacy'))?.publicModule?.exports;",
      'const expoFs = globalThis.expo?.modules?.FileSystem ?? globalThis.expo?.modules?.ExponentFileSystem;',
      'const containerUri = expoFs?.documentDirectory ?? expoFs?.cacheDirectory ?? fsLegacy?.documentDirectory ?? fsLegacy?.cacheDirectory ?? null;',
      'const udidMatch = typeof containerUri === "string" ? containerUri.match(/\\/CoreSimulator\\/Devices\\/([0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12})\\//i) : null;',
      'const simulatorUdid = udidMatch ? udidMatch[1].toUpperCase() : null;',
      `const expectedSimUdid = ${JSON.stringify(expectedSimulatorUdid)};`,
      'if (expectedSimUdid && simulatorUdid !== expectedSimUdid) {',
      '  return { matched: false, simulatorUdid };',
      '}',
      "const store = modules.find((m) => m.verboseName?.endsWith('/store/connection.ts'))?.publicModule?.exports?.useConnectionStore;",
      'const s = store?.getState();',
      'const client = s?.client ?? null;',
      'const connectionGeneration = Number.isSafeInteger(client?.connectionGeneration) ? client.connectionGeneration : null;',
      'const priorProfileIds = Array.isArray(s?.profiles) ? s.profiles.map((p) => p?.id).filter((id) => typeof id === "string") : null;',
      'return { matched: true, initialized: Boolean(s && !s.initializing && client && connectionGeneration !== null && Array.isArray(priorProfileIds)), activeProfileId: typeof s?.activeProfileId === "string" ? s.activeProfileId : null, priorProfileIds, connectionGeneration, simulatorUdid };',
    ].join('\n');
    const baselineDeadline = Date.now() + 15_000;
    let baselineSnapshot = null;
    let cdpTargetId = null;
    let lastBaselineError = null;
    while (Date.now() < baselineDeadline) {
      const remainingMs = baselineDeadline - Date.now();
      if (remainingMs <= 0) break;
      let candidates = [];
      let listOrigin = null;
      let allTargets = [];
      try {
        const listed = await listLeasedCdpCandidates(targetOptions, remainingMs);
        listOrigin = listed.origin;
        allTargets = listed.targets;
        candidates = listed.candidates;
      } catch (error) {
        if (!isRecoverableCdpError(error)) throw error;
        lastBaselineError = sanitizeDiagnosticText(error.stderr || error.message || String(error));
      }
      if (candidates.length === 0) {
        if (!lastBaselineError) {
          lastBaselineError = `No Metro CDP target matched ${expectedDeviceName ?? explicitTargetId} (${bundleId})`;
        }
      } else {
        const leaseAttemptDir =
          process.env.RECIPE_ARTIFACTS_DIR ?? process.env.FARMSLOT_RECIPE_ARTIFACTS_DIR ?? proofDir;
        const relaunchLeasePath = path.join(leaseAttemptDir, 'relaunch-lease.json');
        const relaunchLease = fs.existsSync(relaunchLeasePath)
          ? JSON.parse(fs.readFileSync(relaunchLeasePath, 'utf8'))
          : null;
        // Require either an explicit FARMSLOT_CDP_TARGET_ID or a verified per-device isolation
        // lease from relaunch-connect on a single-client loopback Metro BEFORE attaching.
        let candidate = null;
        let rawBaseline = null;
        try {
          const probed = await probeVerifiedCdpTarget({
            targets: allTargets,
            candidates,
            listOrigin,
            bundleId,
            explicitTargetId,
            expectedSimulatorUdid,
            expectedDeviceName,
            relaunchLease,
            expression: baselineExpr,
            deadlineMs: baselineDeadline,
            maxAttemptMs: 5_000,
          });
          candidate = probed.candidate;
          rawBaseline = probed.raw;
        } catch (error) {
          if (!isRecoverableCdpError(error)) throw error;
          lastBaselineError = sanitizeDiagnosticText(
            error.stderr || error.message || String(error),
          );
        }
        if (rawBaseline !== null && candidate && Date.now() <= baselineDeadline) {
          const parsedBaseline = JSON.parse(rawBaseline);
          const probe = evaluateBaselineProbe(parsedBaseline, expectedSimulatorUdid, candidate.id);
          if (probe.ready) {
            cdpTargetId = candidate.id;
            baselineSnapshot = parsedBaseline;
            break;
          }
          if (probe.reason) lastBaselineError = probe.reason;
        }
      }
      const sleepMs = Math.min(500, Math.max(0, baselineDeadline - Date.now()));
      if (sleepMs > 0) await new Promise((resolve) => setTimeout(resolve, sleepMs));
    }
    assert(
      baselineSnapshot?.initialized === true && cdpTargetId,
      `Could not read initialized Companion connection baseline before filling token; refusing to proceed${lastBaselineError ? ` (last transient error: ${lastBaselineError})` : ''}.`,
    );
    const priorProfileId =
      typeof baselineSnapshot.activeProfileId === 'string'
        ? baselineSnapshot.activeProfileId
        : null;
    const priorProfileIds = Array.isArray(baselineSnapshot.priorProfileIds)
      ? baselineSnapshot.priorProfileIds.filter((id) => typeof id === 'string')
      : [];
    const priorConnectionGeneration = baselineSnapshot.connectionGeneration;
    const attemptDir =
      process.env.RECIPE_ARTIFACTS_DIR ?? process.env.FARMSLOT_RECIPE_ARTIFACTS_DIR ?? proofDir;
    writeJson(path.join(attemptDir, 'connect-baseline.json'), {
      initialized: true,
      priorProfileId,
      priorProfileIds,
      priorConnectionGeneration,
      cdpTargetId,
      expectedSimulatorUdid,
      expectedPort: state.port,
      capturedAt: new Date().toISOString(),
    });
    // Re-check the observed gateway URL field immediately before filling the fixture token.
    await assertObservedGatewayUrlMatches(device, selection, expectedUrl);
    await device.interactions.fill({
      ...selection,
      selector: 'id="companion-native-profile-secret"',
      text: token,
      verify: false,
    });
    console.log(
      JSON.stringify({
        filled: true,
        session: matching[0].name,
        testId: 'companion-native-profile-secret',
      }),
    );
  } else if (phase === 'verify-connected') {
    const state = readState();
    const attemptDir =
      process.env.RECIPE_ARTIFACTS_DIR ?? process.env.FARMSLOT_RECIPE_ARTIFACTS_DIR ?? proofDir;
    const baselinePath = path.join(attemptDir, 'connect-baseline.json');
    assert(
      fs.existsSync(baselinePath),
      `Missing ${baselinePath}; fill-token must capture a fresh connection baseline before verify-connected.`,
    );
    const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    assert.equal(
      baseline.initialized,
      true,
      'Connection baseline was not initialized before Save; refusing stale verification.',
    );
    assert.equal(
      baseline.expectedPort,
      state.port,
      `Connection baseline port (${String(baseline.expectedPort)}) does not match fixture gateway port (${state.port}).`,
    );
    assert(
      typeof baseline.cdpTargetId === 'string' && baseline.cdpTargetId.length > 0,
      'Connection baseline is missing cdpTargetId; refusing unbound CDP verification.',
    );
    assert(
      Number.isSafeInteger(baseline.priorConnectionGeneration),
      'Connection baseline is missing priorConnectionGeneration; refusing stale connection verification.',
    );
    assert(
      Array.isArray(baseline.priorProfileIds),
      'Connection baseline is missing priorProfileIds; refusing verification without prior profile list.',
    );
    const leasedSimulatorUdid =
      process.env.IOS_SIMULATOR &&
      /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/iu.test(
        process.env.IOS_SIMULATOR,
      )
        ? process.env.IOS_SIMULATOR.toUpperCase()
        : null;
    if (leasedSimulatorUdid) {
      assert.equal(
        typeof baseline.expectedSimulatorUdid === 'string'
          ? baseline.expectedSimulatorUdid.toUpperCase()
          : null,
        leasedSimulatorUdid,
        'Connection baseline simulator UDID does not match leased IOS_SIMULATOR; refusing cross-simulator verification.',
      );
    }
    const expectedSimulatorUdid =
      leasedSimulatorUdid ??
      (typeof baseline.expectedSimulatorUdid === 'string'
        ? baseline.expectedSimulatorUdid.toUpperCase()
        : null);
    const expectedOrigin = normalizeGatewayOriginCompat(`ws://127.0.0.1:${state.port}`);
    const expr = [
      'const modules = Array.from(__r.getModules().values());',
      "const store = modules.find((m) => m.verboseName?.endsWith('/store/connection.ts'))?.publicModule?.exports?.useConnectionStore;",
      "const asyncStorage = modules.find((m) => m.verboseName?.includes('@react-native-async-storage/async-storage'))?.publicModule?.exports?.default;",
      "const fsLegacy = modules.find((m) => m.verboseName?.includes('expo-file-system/build/legacy'))?.publicModule?.exports;",
      'const expoFs = globalThis.expo?.modules?.FileSystem ?? globalThis.expo?.modules?.ExponentFileSystem;',
      'const containerUri = expoFs?.documentDirectory ?? expoFs?.cacheDirectory ?? fsLegacy?.documentDirectory ?? fsLegacy?.cacheDirectory ?? null;',
      'const udidMatch = typeof containerUri === "string" ? containerUri.match(/\\/CoreSimulator\\/Devices\\/([0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12})\\//i) : null;',
      'const simulatorUdid = udidMatch ? udidMatch[1].toUpperCase() : null;',
      'const s = store?.getState();',
      'const client = s?.client ?? null;',
      `const sanitizeOrigin = ${normalizeGatewayOriginCompat.toString()};`,
      'const status = s?.status ?? null;',
      'const connectionState = client?.connectionState ?? null;',
      'const connectionGeneration = Number.isSafeInteger(client?.connectionGeneration) ? client.connectionGeneration : null;',
      "const activeProfileId = typeof s?.activeProfileId === 'string' ? s.activeProfileId : null;",
      'const gatewayOrigin = sanitizeOrigin(s?.gatewayUrl ?? null);',
      'const clientGatewayOrigin = sanitizeOrigin(client?.gatewayUrl ?? null);',
      'let fixtureItemFound = false;',
      'let profilePersisted = false;',
      'let storageError = null;',
      'let rpcError = null;',
      `const expectedOrigin = ${JSON.stringify(expectedOrigin)};`,
      `const priorProfileId = ${JSON.stringify(baseline.priorProfileId)};`,
      `const priorProfileIds = ${JSON.stringify(baseline.priorProfileIds)};`,
      `const priorGeneration = ${JSON.stringify(baseline.priorConnectionGeneration)};`,
      `const expectedSimUdid = ${JSON.stringify(expectedSimulatorUdid)};`,
      `const expectedSeededId = ${JSON.stringify(seededId)};`,
      'const inStoreProfiles = Array.isArray(s?.profiles) && s.profiles.some((p) => p?.id === activeProfileId);',
      'const simulatorMatches = !expectedSimUdid || simulatorUdid === expectedSimUdid;',
      'if (',
      '  simulatorMatches &&',
      "  status === 'connected' &&",
      "  connectionState === 'connected' &&",
      '  gatewayOrigin === expectedOrigin &&',
      '  clientGatewayOrigin === expectedOrigin &&',
      '  activeProfileId &&',
      '  activeProfileId !== priorProfileId &&',
      '  !priorProfileIds.includes(activeProfileId) &&',
      '  inStoreProfiles &&',
      '  connectionGeneration !== null &&',
      '  connectionGeneration > priorGeneration &&',
      "  typeof client?.request === 'function'",
      ') {',
      '  try {',
      "    const savedRaw = asyncStorage ? await asyncStorage.getItem('@farmslot:gatewayProfiles') : null;",
      "    const savedActiveId = asyncStorage ? await asyncStorage.getItem('@farmslot:activeGatewayProfileId') : null;",
      "    const savedGatewayUrl = asyncStorage ? await asyncStorage.getItem('@farmslot:gatewayUrl') : null;",
      '    const savedProfiles = typeof savedRaw === "string" ? JSON.parse(savedRaw) : [];',
      '    profilePersisted =',
      '      Array.isArray(savedProfiles) &&',
      '      savedProfiles.some((p) => p?.id === activeProfileId && sanitizeOrigin(p?.url) === expectedOrigin) &&',
      '      savedActiveId === activeProfileId &&',
      '      sanitizeOrigin(savedGatewayUrl) === expectedOrigin;',
      '  } catch (err) {',
      '    storageError = String(err?.message ?? err);',
      '  }',
      '  if (!storageError) {',
      '    const sBeforeRpc = store?.getState();',
      '    const clientBeforeRpc = sBeforeRpc?.client ?? null;',
      '    const sameGenerationBeforeRpc =',
      '      clientBeforeRpc === client &&',
      "      sBeforeRpc?.status === 'connected' &&",
      "      clientBeforeRpc?.connectionState === 'connected' &&",
      '      sBeforeRpc?.activeProfileId === activeProfileId &&',
      '      clientBeforeRpc?.connectionGeneration === connectionGeneration &&',
      '      sanitizeOrigin(sBeforeRpc?.gatewayUrl ?? null) === expectedOrigin &&',
      '      sanitizeOrigin(clientBeforeRpc?.gatewayUrl ?? null) === expectedOrigin;',
      '    if (sameGenerationBeforeRpc) {',
      '      try {',
      "        const res = await client.request('backlog.list', {}, 5000);",
      '        const sAfterRpc = store?.getState();',
      '        const clientAfterRpc = sAfterRpc?.client ?? null;',
      '        const sameGenerationAfterRpc =',
      '          clientAfterRpc === client &&',
      "          sAfterRpc?.status === 'connected' &&",
      "          clientAfterRpc?.connectionState === 'connected' &&",
      '          sAfterRpc?.activeProfileId === activeProfileId &&',
      '          clientAfterRpc?.connectionGeneration === connectionGeneration &&',
      '          sanitizeOrigin(sAfterRpc?.gatewayUrl ?? null) === expectedOrigin &&',
      '          sanitizeOrigin(clientAfterRpc?.gatewayUrl ?? null) === expectedOrigin;',
      '        fixtureItemFound =',
      '          sameGenerationAfterRpc &&',
      '          Array.isArray(res?.items) &&',
      '          res.items.some((item) => item?.id === expectedSeededId);',
      '      } catch (err) {',
      '        rpcError = String(err?.message ?? err);',
      '      }',
      '    }',
      '  }',
      '}',
      'return { status, connectionState, connectionGeneration, gatewayOrigin, clientGatewayOrigin, activeProfileId, simulatorUdid, profilePersisted, fixtureItemFound, storageError, rpcError };',
    ].join('\n');
    const bundleId = process.env.BUNDLE_ID ?? 'net.siteed.farmslot.development';
    const explicitTargetId = process.env.FARMSLOT_CDP_TARGET_ID?.trim() || undefined;
    const verifyMetroOrigin = resolveSlotMetroOrigin(process.env, {
      explicitTargetId,
    });
    const relaunchLeasePath = path.join(attemptDir, 'relaunch-lease.json');
    const relaunchLease = fs.existsSync(relaunchLeasePath)
      ? JSON.parse(fs.readFileSync(relaunchLeasePath, 'utf8'))
      : null;
    const deadline = Date.now() + 30_000;
    let lastSnapshot = null;
    let connectedSnapshot = null;
    let lastVerifyError = null;
    while (Date.now() < deadline) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      let raw = null;
      try {
        const listed = await listLeasedCdpCandidates(
          {
            bundleId,
            platform: process.env.PLATFORM?.startsWith('android') ? 'android' : 'ios',
            explicitTargetId: baseline.cdpTargetId,
            metroOrigin: verifyMetroOrigin,
          },
          capCdpAttemptTimeoutMs(remainingMs, 5_000),
        );
        if (listed.candidates.length === 0) {
          lastVerifyError = `Metro CDP target ${baseline.cdpTargetId} not found on ${sanitizeGatewayOrigin(listed.origin) ?? '<invalid-url>'}`;
        } else {
          const probed = await probeVerifiedCdpTarget({
            targets: listed.targets,
            candidates: listed.candidates,
            listOrigin: listed.origin,
            metroOrigin: verifyMetroOrigin,
            bundleId,
            explicitTargetId,
            expectedTargetId: baseline.cdpTargetId,
            expectedSimulatorUdid,
            expectedDeviceName: undefined,
            relaunchLease,
            expression: expr,
            deadlineMs: deadline,
            maxAttemptMs: 6_000,
          });
          raw = probed.raw;
        }
      } catch (error) {
        if (!isRecoverableCdpError(error)) throw error;
        lastVerifyError = sanitizeDiagnosticText(error.stderr || error.message || String(error));
      }
      if (raw !== null && Date.now() <= deadline) {
        const parsed = JSON.parse(raw);
        assertNoFatalConnectionProbeError(parsed);
        lastSnapshot = {
          status: parsed?.status ?? null,
          connectionState: parsed?.connectionState ?? null,
          connectionGeneration: parsed?.connectionGeneration ?? null,
          gatewayOrigin: normalizeGatewayOriginCompat(parsed?.gatewayOrigin ?? null),
          clientGatewayOrigin: normalizeGatewayOriginCompat(parsed?.clientGatewayOrigin ?? null),
          activeProfileId:
            typeof parsed?.activeProfileId === 'string' ? parsed.activeProfileId : null,
          simulatorUdid: typeof parsed?.simulatorUdid === 'string' ? parsed.simulatorUdid : null,
          profilePersisted: parsed?.profilePersisted === true,
          fixtureItemFound: parsed?.fixtureItemFound === true,
          ...(parsed?.rpcError
            ? { rpcError: sanitizeDiagnosticText(String(parsed.rpcError)) }
            : {}),
        };
        if (
          isFreshConnectedSnapshot(lastSnapshot, {
            expectedOrigin,
            priorProfileId: baseline.priorProfileId,
            priorProfileIds: baseline.priorProfileIds,
            priorConnectionGeneration: baseline.priorConnectionGeneration,
            expectedSimulatorUdid,
          })
        ) {
          connectedSnapshot = lastSnapshot;
          break;
        }
      }
      const sleepMs = Math.min(1000, Math.max(0, deadline - Date.now()));
      if (sleepMs > 0) await new Promise((resolve) => setTimeout(resolve, sleepMs));
    }
    assert(
      connectedSnapshot,
      `Companion did not connect a newly saved profile to fixture gateway ${expectedOrigin} within 30s (priorProfileId=${String(baseline.priorProfileId)}, priorConnectionGeneration=${String(baseline.priorConnectionGeneration)}, last=${JSON.stringify(lastSnapshot)}${lastVerifyError ? `, lastTransientError=${JSON.stringify(lastVerifyError)}` : ''})`,
    );
    evidence('backlog-connected', {
      ...connectedSnapshot,
      priorProfileId: baseline.priorProfileId,
      priorConnectionGeneration: baseline.priorConnectionGeneration,
      cdpTargetId: baseline.cdpTargetId,
    });
    console.log(
      JSON.stringify({
        connected: true,
        gatewayOrigin: connectedSnapshot.gatewayOrigin,
        activeProfileId: connectedSnapshot.activeProfileId,
        connectionGeneration: connectedSnapshot.connectionGeneration,
        fixtureItemFound: connectedSnapshot.fixtureItemFound,
      }),
    );
  } else if (phase === 'open-create') {
    openUrl('/backlog/create');
  } else if (phase === 'verify-refusal') {
    const items = await backlogItems();
    assert.equal(
      items.some((item) => item.title === createdTitle),
      false,
      'saving an unavailable WARM row must not create a COLD fallback item',
    );
    evidence('backlog-warm-refused', { created: false });
  } else if (phase === 'verify-create') {
    const created = (await backlogItems())
      .filter((item) => item.title === createdTitle)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    evidence('backlog-created', created ?? null);
    assert(created, 'Companion create must persist the backlog item');
    assert.deepEqual(
      created.reviewSequence,
      [
        { runner: 'codex', model: 'gpt-6.1-sol', effort: 'high', mode: 'cold' },
        { runner: 'codex', model: 'gpt-6.1-sol', effort: 'high', mode: 'cold' },
      ],
      'Companion preserves ordered model and effort choices after explicit COLD recovery',
    );
    assert.equal(created.reviewSequenceContext, undefined, 'COLD rows carry no retained lineage');
  } else if (phase === 'open-edit') {
    openUrl(`/backlog/edit/${seededId}`);
  } else if (phase === 'verify-edit') {
    // Saving closes the edit screen, so the persisted item is the signal; the save is async.
    let repaired;
    for (let attempt = 0; attempt < 20; attempt++) {
      repaired = (await backlogItems()).find((item) => item.id === seededId);
      if (repaired?.reviewSequence?.[0]?.mode === 'warm') break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    evidence('backlog-after-edit', repaired ?? null);
    assert.deepEqual(
      repaired?.reviewSequence,
      [{ runner: 'codex', model: 'gpt-6.1-sol', effort: 'high', mode: 'warm' }],
      'editing preserves the runner, model and effort while changing mode',
    );
    assert.deepEqual(
      repaired.reviewSequenceContext,
      {
        reviewLineages: [
          { repository: 'validation/companion-proof', prNumber: 901, reviewId: 'proof-review-901' },
        ],
      },
      'the saved WARM row preserves its configured lineage context',
    );
  } else if (phase === 'cleanup') {
    if (fs.existsSync(statePath)) {
      const { pid } = readState();
      try {
        process.kill(-pid, 'SIGTERM');
      } catch (error) {
        // The owned process group already exited.
        if (error.code !== 'ESRCH') throw error;
      }
    }
    fs.rmSync(proofDir, { recursive: true, force: true });
  } else {
    throw new Error(`Unknown phase ${phase}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runPhase(process.argv[2]);
}
