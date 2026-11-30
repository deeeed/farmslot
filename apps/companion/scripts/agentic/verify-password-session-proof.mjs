#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  openAndroidDevClient,
  openAndroidUrl,
  openSimulatorDevClient,
  waitForSimulatorRecipeBridge,
} from './simulator-dev-client.mjs';

function normalizeLoopbackUrl(value) {
  const parsed = new URL(value);
  const path = parsed.pathname.replace(/\/+$/, '') || '/ws';
  return `${parsed.protocol}//${parsed.host}${path}`;
}

function sha256Hex(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function createPasswordFingerprint(
  expectedPassword,
  salt = randomBytes(16).toString('hex'),
) {
  if (typeof expectedPassword !== 'string' || !expectedPassword) {
    throw new Error('Cannot build password fingerprint for an empty password.');
  }
  if (typeof salt !== 'string' || !salt) {
    throw new Error('Cannot build password fingerprint without a non-empty salt.');
  }
  const checks = [
    {
      length: expectedPassword.length,
      digest: sha256Hex(`${salt}:${expectedPassword}`),
    },
  ];
  const trimmed = expectedPassword.trim();
  if (trimmed && trimmed !== expectedPassword) {
    checks.push({
      length: trimmed.length,
      digest: sha256Hex(`${salt}:${trimmed}`),
    });
  }
  return { salt, checks };
}

export function buildPasswordCheckProbeSource(probePath, expectedPassword, options = {}) {
  const fingerprint = createPasswordFingerprint(expectedPassword, options.salt);
  return `const __EXPECTED_PASSWORD_CHECK__ = ${JSON.stringify(fingerprint)};\n${readFileSync(probePath, 'utf8')}`;
}

function isPasswordFingerprint(value) {
  return Boolean(
    value &&
    typeof value === 'object' &&
    typeof value.salt === 'string' &&
    value.salt.length > 0 &&
    Array.isArray(value.checks) &&
    value.checks.length > 0 &&
    value.checks.every(
      (entry) =>
        entry &&
        typeof entry.length === 'number' &&
        Number.isInteger(entry.length) &&
        entry.length > 0 &&
        typeof entry.digest === 'string' &&
        /^[0-9a-f]{64}$/u.test(entry.digest),
    ),
  );
}

function stringMatchesSecret(text, secretOrCheck) {
  if (typeof text !== 'string') return false;
  if (typeof secretOrCheck === 'string') {
    return secretOrCheck.length > 0 && text.includes(secretOrCheck);
  }
  if (!isPasswordFingerprint(secretOrCheck)) return false;
  for (const check of secretOrCheck.checks) {
    if (text.length < check.length) continue;
    for (let i = 0; i <= text.length - check.length; i += 1) {
      if (sha256Hex(`${secretOrCheck.salt}:${text.slice(i, i + check.length)}`) === check.digest) {
        return true;
      }
    }
  }
  return false;
}

export function containsDecodedSecret(value, secretOrCheck, depth = 0) {
  if (!secretOrCheck || depth > 4 || value === null || value === undefined) return false;
  if (typeof value === 'string') {
    if (stringMatchesSecret(value, secretOrCheck)) return true;
    const trimmed = value.trim();
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"'))
    ) {
      try {
        return containsDecodedSecret(JSON.parse(trimmed), secretOrCheck, depth + 1);
      } catch {
        return false;
      }
    }
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((entry) => containsDecodedSecret(entry, secretOrCheck, depth + 1));
  }
  if (typeof value === 'object') {
    return Object.entries(value).some(
      ([key, entry]) =>
        stringMatchesSecret(key, secretOrCheck) ||
        containsDecodedSecret(entry, secretOrCheck, depth + 1),
    );
  }
  return false;
}

export function inspectCompanionStorageForPassword(
  rawProfiles,
  rawSecretRecord,
  activeProfile,
  expectedPasswordOrCheck,
) {
  const secretCheck =
    typeof expectedPasswordOrCheck === 'string' && expectedPasswordOrCheck
      ? createPasswordFingerprint(expectedPasswordOrCheck)
      : isPasswordFingerprint(expectedPasswordOrCheck)
        ? expectedPasswordOrCheck
        : null;
  let parsedSecret = null;
  if (typeof rawSecretRecord === 'string') {
    try {
      parsedSecret = JSON.parse(rawSecretRecord);
    } catch {
      parsedSecret = null;
    }
  }
  const passwordPersisted =
    containsDecodedSecret(rawProfiles, secretCheck) ||
    containsDecodedSecret(rawSecretRecord, secretCheck);
  const allowedTopKeys = new Set(['format', 'kind', 'gatewayUrl', 'auth']);
  const allowedAuthKeys = new Set(['refreshToken', 'session']);
  const secureStoreIsPersonSessionOnly = Boolean(
    parsedSecret &&
    typeof parsedSecret === 'object' &&
    !Array.isArray(parsedSecret) &&
    Object.keys(parsedSecret).every((key) => allowedTopKeys.has(key)) &&
    parsedSecret.format === 'farmslot.profile-login.v1' &&
    parsedSecret.kind === 'person' &&
    typeof parsedSecret.gatewayUrl === 'string' &&
    parsedSecret.auth &&
    typeof parsedSecret.auth === 'object' &&
    !Array.isArray(parsedSecret.auth) &&
    Object.keys(parsedSecret.auth).every((key) => allowedAuthKeys.has(key)) &&
    typeof parsedSecret.auth.refreshToken === 'string' &&
    Boolean(parsedSecret.auth.session && typeof parsedSecret.auth.session === 'object'),
  );
  const profileHasNoPasswordSecret = Boolean(
    activeProfile && activeProfile.authMode !== 'password' && !activeProfile.presetSecret,
  );
  const storageRedactionVerified = Boolean(
    secretCheck &&
    !passwordPersisted &&
    typeof rawProfiles === 'string' &&
    typeof rawSecretRecord === 'string' &&
    secureStoreIsPersonSessionOnly &&
    profileHasNoPasswordSecret,
  );
  return { passwordPersisted, storageRedactionVerified };
}

export function resolveProofStatePath(
  explicitStatePath,
  artifactsDir = process.env.RECIPE_ARTIFACTS_DIR ?? process.env.FARMSLOT_RECIPE_ARTIFACTS_DIR,
) {
  if (typeof explicitStatePath === 'string' && explicitStatePath.trim()) {
    return resolve(explicitStatePath);
  }
  if (!artifactsDir) {
    throw new Error(
      'Cannot resolve attempt-private proof state path: pass --state <file> or set RECIPE_ARTIFACTS_DIR.',
    );
  }
  return resolve(artifactsDir, 'password-session-proof.json');
}

export function readRequiredBaselineState(statePath) {
  if (!existsSync(statePath)) {
    throw new Error(
      `Missing baseline proof state ${statePath}. Run the baseline step in this recipe attempt before capture.`,
    );
  }
  const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
  return assertPasswordSessionBaselineReady(parsed);
}

export function resolveFixturePathFromInvocation(
  artifactsDir = process.env.RECIPE_ARTIFACTS_DIR ?? process.env.FARMSLOT_RECIPE_ARTIFACTS_DIR,
) {
  if (!artifactsDir) {
    throw new Error(
      'Cannot resolve fixture_path from recipe invocation: RECIPE_ARTIFACTS_DIR is not set.',
    );
  }
  const invocationPath = resolve(artifactsDir, 'recipe-invocation.json');
  const invocation = JSON.parse(readFileSync(invocationPath, 'utf8'));
  const fixturePath = invocation?.params?.fixture_path;
  if (typeof fixturePath !== 'string' || !fixturePath.trim()) {
    throw new Error(`Recipe invocation ${invocationPath} does not contain a valid fixture_path.`);
  }
  return fixturePath;
}

const PAIRING_CODE_PATTERN = /^[A-Za-z0-9_-]{32}$/u;

/**
 * Ensures password fixtures match the unified sign-in form's password branch and cannot
 * accidentally authenticate via an `fs_` token or a 32-char base64url pairing code.
 */
export function assertPasswordFixtureSecret(password, sourceLabel = 'Password fixture') {
  if (typeof password !== 'string' || !password.trim()) {
    throw new Error(`${sourceLabel} contains an empty password.`);
  }
  const trimmed = password.trim();
  if (trimmed.startsWith('fs_')) {
    throw new Error(
      `${sourceLabel} contains a token credential (fs_...); password proof requires a person password.`,
    );
  }
  if (PAIRING_CODE_PATTERN.test(trimmed)) {
    throw new Error(
      `${sourceLabel} contains a pairing-code-shaped secret; password proof requires a person password.`,
    );
  }
}

export function readPasswordFixture(fixturePath) {
  const raw = readFileSync(resolve(fixturePath), 'utf8');
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || typeof parsed.password !== 'string') {
      throw new Error(`Password fixture ${fixturePath} must provide a non-empty password string.`);
    }
    const password = parsed.password.replace(/\r?\n$/u, '');
    assertPasswordFixtureSecret(password, `Password fixture ${fixturePath}`);
    const principalId =
      typeof parsed.principalId === 'string' && parsed.principalId.trim()
        ? parsed.principalId.trim()
        : undefined;
    return { password, ...(principalId ? { principalId } : {}) };
  }
  const password = raw.replace(/\r?\n$/u, '');
  assertPasswordFixtureSecret(password, `Password fixture ${fixturePath}`);
  return { password };
}

export function assertPasswordSessionIdentity(snapshot, expectedPort, expectedPrincipal) {
  if (!snapshot || typeof snapshot !== 'object') {
    throw new Error('Missing password session probe snapshot.');
  }
  const expectedUrl = `ws://127.0.0.1:${expectedPort}/ws`;
  if (!snapshot.gatewayUrl || normalizeLoopbackUrl(snapshot.gatewayUrl) !== expectedUrl) {
    throw new Error(
      `Expected Companion gateway URL ${expectedUrl}, got ${snapshot.gatewayUrl ?? 'unset'}.`,
    );
  }
  if (!snapshot.principalId || typeof snapshot.principalId !== 'string') {
    throw new Error('Expected Companion to report an authenticated principalId.');
  }
  if (expectedPrincipal && snapshot.principalId !== expectedPrincipal) {
    throw new Error(
      `Expected authenticated principal '${expectedPrincipal}', got '${snapshot.principalId}'.`,
    );
  }
  if (!snapshot.sessionId || typeof snapshot.sessionId !== 'string') {
    throw new Error('Expected Companion to hold an issued device sessionId.');
  }
  if (snapshot.activeOnGateway !== true) {
    throw new Error(`Session ${snapshot.sessionId} was not confirmed active on the gateway.`);
  }
  if (snapshot.passwordPersisted !== false) {
    throw new Error('Raw fixture password was persisted in Companion storage.');
  }
  if (snapshot.storageRedactionVerified !== true) {
    throw new Error(
      'Companion storage redaction check did not confirm person-session-only persistence without raw password.',
    );
  }
  return {
    gatewayUrl: normalizeLoopbackUrl(snapshot.gatewayUrl),
    principalId: snapshot.principalId,
    sessionId: snapshot.sessionId,
    activeOnGateway: true,
    passwordPersisted: false,
    storageRedactionVerified: true,
  };
}

export function assertPasswordSessionBaselineReady(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || snapshot.initialized !== true) {
    throw new Error('Companion connection store has not finished restoring saved sessions yet.');
  }
  const priorSessionId =
    typeof snapshot.priorSessionId === 'string' && snapshot.priorSessionId
      ? snapshot.priorSessionId
      : null;
  const priorSessionIds = new Set(
    Array.isArray(snapshot.priorSessionIds)
      ? snapshot.priorSessionIds.filter((entry) => typeof entry === 'string' && entry.length > 0)
      : [],
  );
  if (priorSessionId) priorSessionIds.add(priorSessionId);
  return {
    initialized: true,
    priorSessionId,
    priorSessionIds: Array.from(priorSessionIds),
    priorGatewayUrl:
      typeof snapshot.priorGatewayUrl === 'string' && snapshot.priorGatewayUrl
        ? snapshot.priorGatewayUrl
        : null,
  };
}

export function assertPasswordSessionCreated(
  snapshot,
  expectedPort,
  expectedPrincipal,
  priorSessionRef,
) {
  const verified = assertPasswordSessionIdentity(snapshot, expectedPort, expectedPrincipal);
  const priorIds = new Set();
  if (typeof priorSessionRef === 'string' && priorSessionRef) {
    priorIds.add(priorSessionRef);
  } else if (Array.isArray(priorSessionRef)) {
    for (const id of priorSessionRef) {
      if (typeof id === 'string' && id) priorIds.add(id);
    }
  }
  if (priorIds.has(verified.sessionId)) {
    throw new Error(
      `Password sign-in did not create a new device session (still ${verified.sessionId}).`,
    );
  }
  const priorSessionIds = Array.from(priorIds);
  return {
    ...verified,
    priorSessionId: priorSessionIds[0] ?? null,
    priorSessionIds,
  };
}

export function assertPasswordSessionIdentityMatch(before, after, expectedPort, expectedPrincipal) {
  const priorRefs = Array.isArray(before?.priorSessionIds)
    ? before.priorSessionIds
    : (before?.priorSessionId ?? null);
  const verifiedBefore = assertPasswordSessionCreated(
    before,
    expectedPort,
    expectedPrincipal,
    priorRefs,
  );
  const verifiedAfter = assertPasswordSessionIdentity(after, expectedPort, expectedPrincipal);
  if (verifiedAfter.gatewayUrl !== verifiedBefore.gatewayUrl) {
    throw new Error(
      `Gateway URL changed across relaunch (${verifiedBefore.gatewayUrl} -> ${verifiedAfter.gatewayUrl}).`,
    );
  }
  if (verifiedAfter.principalId !== verifiedBefore.principalId) {
    throw new Error(
      `Principal changed across relaunch (${verifiedBefore.principalId} -> ${verifiedAfter.principalId}).`,
    );
  }
  if (verifiedAfter.sessionId !== verifiedBefore.sessionId) {
    throw new Error(
      `Device sessionId changed across relaunch (${verifiedBefore.sessionId} -> ${verifiedAfter.sessionId}).`,
    );
  }
  return verifiedAfter;
}

export async function waitForPasswordSessionSnapshot(readSnapshot, verifySnapshot, options = {}) {
  const timeoutMs = options.timeoutMs ?? 45_000;
  const intervalMs = options.intervalMs ?? 500;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms) => delay(ms));
  const deadline = now() + timeoutMs;
  let lastError;
  for (;;) {
    try {
      const snapshot = await readSnapshot();
      return verifySnapshot(snapshot);
    } catch (error) {
      lastError = error;
    }
    if (now() >= deadline) {
      const detail = lastError instanceof Error ? lastError.message : String(lastError);
      throw new Error(`Timed out after ${timeoutMs}ms waiting for password session: ${detail}`);
    }
    await sleep(intervalMs);
  }
}

function readProbeSnapshot(probeFile, expectedPassword) {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const probePath = resolve(scriptDir, 'probes', probeFile);
  if (typeof expectedPassword === 'string') {
    const probeSource = buildPasswordCheckProbeSource(probePath, expectedPassword);
    const stdout = execFileSync(process.execPath, [resolve(scriptDir, 'cdp-eval.mjs'), '--stdin'], {
      encoding: 'utf8',
      input: probeSource,
    }).trim();
    return JSON.parse(stdout);
  }
  const stdout = execFileSync(
    process.execPath,
    [resolve(scriptDir, 'cdp-eval.mjs'), '--file', probePath],
    { encoding: 'utf8' },
  ).trim();
  return JSON.parse(stdout);
}

export async function fillCredentialsFromFixture({
  fixturePath,
  secretTestId = 'companion-native-profile-secret',
  usernameTestId = 'companion-native-profile-username',
  switchUserTestId = 'companion-native-profile-switch-user',
  selection,
  interactions,
}) {
  const { password, principalId } = readPasswordFixture(fixturePath);
  if (principalId) {
    // Reveal the optional username input via "Sign in as another user" when it is not yet shown
    // (on a PRINCIPAL_REQUIRED retry the toggle is already hidden and the username input is visible).
    try {
      await interactions.press({
        ...selection,
        selector: `id="${switchUserTestId}"`,
      });
    } catch {
      // Proceed to fill the username field directly; if neither exists, fill() surfaces the error.
    }
    await interactions.fill({
      ...selection,
      selector: `id="${usernameTestId}"`,
      text: principalId,
      verify: false,
    });
  }
  await interactions.fill({
    ...selection,
    selector: `id="${secretTestId}"`,
    text: password,
    verify: false,
  });
  return { filled: true, testId: secretTestId, usernameFilled: Boolean(principalId) };
}

export function resolveCompanionPlatform(env = process.env) {
  const explicit = env.PLATFORM?.trim().toLowerCase();
  if (explicit === 'android' || explicit === 'ios') return explicit;
  if ((env.ADB_SERIAL || env.ANDROID_SERIAL) && !env.IOS_SIMULATOR) return 'android';
  return 'ios';
}

export async function relaunchCompanionApp(options = {}) {
  const env = options.env ?? process.env;
  const runCommand = options.runCommand ?? execFileSync;
  const openIos = options.openIos ?? openSimulatorDevClient;
  const openAndroid = options.openAndroid ?? openAndroidDevClient;
  const platform = resolveCompanionPlatform(env);
  const bundleId = env.BUNDLE_ID ?? env.FARMSLOT_RECIPE_APP_ID ?? 'net.siteed.farmslot.development';
  if (platform === 'android') {
    const serial = env.ADB_SERIAL ?? env.ANDROID_SERIAL;
    if (!serial) {
      throw new Error('Android relaunch requires ADB_SERIAL or ANDROID_SERIAL.');
    }
    runCommand('adb', ['-s', serial, 'shell', 'am', 'force-stop', bundleId]);
    await openAndroid(serial, bundleId, { waitForBridge: false });
    return { platform, serial, bundleId };
  }
  const simulator = env.IOS_SIMULATOR;
  if (!simulator) {
    throw new Error('iOS relaunch requires IOS_SIMULATOR.');
  }
  runCommand('xcrun', ['simctl', 'terminate', simulator, bundleId]);
  await openIos(simulator, { waitForBridge: false });
  return { platform, simulator, bundleId };
}

export function openCompanionRoute(route = '/connection', options = {}) {
  const env = options.env ?? process.env;
  const runCommand = options.runCommand ?? execFileSync;
  const openAndroid = options.openAndroid ?? openAndroidUrl;
  const platform = resolveCompanionPlatform(env);
  const bundleId = env.BUNDLE_ID ?? env.FARMSLOT_RECIPE_APP_ID ?? 'net.siteed.farmslot.development';
  const scheme = env.APP_SCHEME ?? 'farmslot-development';
  const normalizedRoute = route.startsWith('/') ? route : `/${route}`;
  const url = `${scheme}://${normalizedRoute}`;
  if (platform === 'android') {
    const serial = env.ADB_SERIAL ?? env.ANDROID_SERIAL;
    if (!serial) {
      throw new Error('Android deep link requires ADB_SERIAL or ANDROID_SERIAL.');
    }
    openAndroid(serial, bundleId, url);
    return { platform, serial, bundleId, url };
  }
  const simulator = env.IOS_SIMULATOR;
  if (!simulator) {
    throw new Error('iOS deep link requires IOS_SIMULATOR.');
  }
  runCommand('xcrun', ['simctl', 'openurl', simulator, url]);
  return { platform, simulator, bundleId, url };
}

async function fillSecretFromFixture(fixturePath, testId = 'companion-native-profile-secret') {
  const { createAgentDeviceClient } = await import('agent-device');
  const stateDir = process.env.FARMSLOT_AGENT_DEVICE_STATE_DIR;
  const platform = resolveCompanionPlatform(process.env);
  const deviceId =
    platform === 'ios'
      ? process.env.IOS_SIMULATOR
      : (process.env.ADB_SERIAL ?? process.env.ANDROID_SERIAL);
  if (!stateDir || !deviceId) {
    throw new Error(
      'fill-secret requires FARMSLOT_AGENT_DEVICE_STATE_DIR and IOS_SIMULATOR (or ADB_SERIAL/ANDROID_SERIAL).',
    );
  }
  const device = createAgentDeviceClient({ stateDir });
  const sessions = (await device.sessions.list()).filter(
    (session) => session.device?.id === deviceId || session.device?.ios?.udid === deviceId,
  );
  if (sessions.length !== 1) {
    throw new Error(
      `Expected one active agent-device session for ${deviceId}, found ${sessions.length}.`,
    );
  }
  const selection = {
    session: sessions[0].name,
    platform,
    target: 'mobile',
    ...(platform === 'ios' ? { udid: deviceId } : {}),
  };
  return await fillCredentialsFromFixture({
    fixturePath,
    secretTestId: testId,
    selection,
    interactions: device.interactions,
  });
}

function parseCliArgs(argv) {
  const mode = argv[0];
  let port;
  let statePath;
  let stateInArtifacts = false;
  let principal;
  let fixturePath;
  let fixtureFromInvocation = false;
  let testId;
  let timeoutMs;
  for (let i = 1; i < argv.length; i += 1) {
    if (argv[i] === '--port') port = Number(argv[++i]);
    else if (argv[i] === '--state') statePath = argv[++i];
    else if (argv[i] === '--state-in-artifacts') stateInArtifacts = true;
    else if (argv[i] === '--principal') principal = argv[++i];
    else if (argv[i] === '--fixture') fixturePath = argv[++i];
    else if (argv[i] === '--fixture-from-invocation') fixtureFromInvocation = true;
    else if (argv[i] === '--test-id') testId = argv[++i];
    else if (argv[i] === '--timeout-ms') timeoutMs = Number(argv[++i]);
  }
  if (fixtureFromInvocation && !fixturePath) {
    fixturePath = resolveFixturePathFromInvocation();
  }
  if (stateInArtifacts && !statePath) {
    statePath = resolveProofStatePath(undefined);
  }
  if (mode === 'relaunch' || mode === 'open-connection') {
    return { mode };
  }
  if (mode === 'wait-ready') {
    return { mode, timeoutMs };
  }
  if (mode === 'baseline' && statePath) {
    return { mode, statePath, timeoutMs };
  }
  if (mode === 'fill-secret' && fixturePath) {
    return { mode, fixturePath, testId };
  }
  if (['capture', 'verify'].includes(mode) && Number.isInteger(port) && port > 0 && statePath) {
    return { mode, port, statePath, principal, fixturePath, timeoutMs };
  }
  throw new Error(
    'Usage: node scripts/agentic/verify-password-session-proof.mjs <relaunch|wait-ready|open-connection|baseline|fill-secret|capture|verify> [--port <port>] [--fixture <file> | --fixture-from-invocation] [--state <file> | --state-in-artifacts] [--principal <id>] [--timeout-ms <ms>]',
  );
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseCliArgs(process.argv.slice(2));
  const platform = resolveCompanionPlatform(process.env);
  if (args.mode === 'relaunch') {
    const relaunched = await relaunchCompanionApp();
    console.log(JSON.stringify({ relaunched }));
  } else if (args.mode === 'wait-ready') {
    if (process.env.METRO_PORT) {
      await waitForSimulatorRecipeBridge({
        platform,
        simulator: process.env.IOS_SIMULATOR,
      });
    }
    const ready = await waitForPasswordSessionSnapshot(
      () => readProbeSnapshot('password-session-prior.js'),
      assertPasswordSessionBaselineReady,
      { timeoutMs: args.timeoutMs ?? 60_000 },
    );
    console.log(JSON.stringify({ ready: true, initialized: ready.initialized }));
  } else if (args.mode === 'open-connection') {
    const opened = openCompanionRoute('/connection');
    console.log(JSON.stringify({ opened }));
  } else if (args.mode === 'baseline') {
    if (process.env.METRO_PORT) {
      await waitForSimulatorRecipeBridge({
        platform,
        simulator: process.env.IOS_SIMULATOR,
      });
    }
    const baseline = await waitForPasswordSessionSnapshot(
      () => readProbeSnapshot('password-session-prior.js'),
      assertPasswordSessionBaselineReady,
      { timeoutMs: args.timeoutMs ?? 30_000 },
    );
    mkdirSync(dirname(args.statePath), { recursive: true });
    writeFileSync(args.statePath, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8');
    console.log(JSON.stringify({ baseline }));
  } else if (args.mode === 'fill-secret') {
    const filled = await fillSecretFromFixture(args.fixturePath, args.testId);
    console.log(JSON.stringify(filled));
  } else {
    const fixture = args.fixturePath ? readPasswordFixture(args.fixturePath) : null;
    const expectedPrincipal = args.principal ?? fixture?.principalId;
    const expectedPassword = fixture?.password;
    if (args.mode === 'capture') {
      const prior = readRequiredBaselineState(args.statePath);
      const priorIds = new Set(prior.priorSessionIds);
      if (prior.priorSessionId) priorIds.add(prior.priorSessionId);
      const captured = await waitForPasswordSessionSnapshot(
        () => readProbeSnapshot('password-session-identity.js', expectedPassword),
        (live) =>
          assertPasswordSessionCreated(live, args.port, expectedPrincipal, Array.from(priorIds)),
        { timeoutMs: args.timeoutMs ?? 30_000 },
      );
      mkdirSync(dirname(args.statePath), { recursive: true });
      writeFileSync(args.statePath, `${JSON.stringify(captured, null, 2)}\n`, 'utf8');
      console.log(JSON.stringify({ captured }));
    } else {
      if (process.env.METRO_PORT) {
        await waitForSimulatorRecipeBridge({
          platform,
          simulator: process.env.IOS_SIMULATOR,
        });
      }
      const before = JSON.parse(readFileSync(args.statePath, 'utf8'));
      const verified = await waitForPasswordSessionSnapshot(
        () => readProbeSnapshot('password-session-identity.js', expectedPassword),
        (live) => assertPasswordSessionIdentityMatch(before, live, args.port, expectedPrincipal),
        { timeoutMs: args.timeoutMs ?? 45_000 },
      );
      console.log(JSON.stringify({ verified }));
    }
  }
}
