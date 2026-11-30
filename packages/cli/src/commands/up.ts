// commands/up.ts — start/stop the local gateway as a background service.
//
// `farmslot up` runs the gateway daemon detached with token auth and an
// all-interfaces bind, so a phone (see `farmslot pair`) can reach it, and serves
// the built Command Center dashboard on the same port. It registers a `local`
// authed profile for subsequent commands (pair, fleet, …). `farmslot down`
// stops it. pid + log live under <FARMSLOT_HOME> (default ~/.farmslot).
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { hostname, networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { Command } from 'commander';

import {
  activePersonSession,
  assertPersonPassword,
  type CredentialStore,
  CredentialStoreRuntime,
  CredentialStoreWriter,
  generateCredentialId,
  isGlobalAdminBinding,
  parseCredentialWire,
  readCredentialStoreOffline,
  verifySecret,
  VIRTUAL_PRINCIPAL_IDS,
} from '@farmslot/credential-store';
import {
  type CredentialIssueResult,
  type CredentialListResult,
  hasAuthErrorCode,
  type PairingCreateResult,
  parsePersonSessionToken,
  PersonSessionChangedError,
  type PrincipalCreateResult,
  type PrincipalListResult,
  samePersonSessionAuthority,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';

import { bold, cyan, dim, green, red, yellow } from '../colors.js';
import { probeGatewayAuth } from '../gateway-auth.js';
import {
  GatewayClient,
  GatewayConnectionError,
  type GatewayCredential,
  GatewayRpcError,
} from '../gateway-client.js';
import {
  DEFAULT_GATEWAY_PORT,
  DEFAULT_GATEWAY_URL,
  loadProfiles,
  saveProfiles,
  storedProfileCredential,
} from '../gateway-profiles.js';
import {
  acquireInstallClaim,
  GatewayServiceError,
  type InstallClaimOwner,
  releaseInstallClaim,
} from '../gateway-service.js';
import { resolveGatewayTls } from '../gateway-tls.js';
import { UI_BUILD_ARGS } from '../onboarding/update.js';
import { repoRoot } from '../onboarding/workspace.js';
import { OutputContext } from '../output.js';
import { compiledEntryPath, serviceEntry, sourceEntryPath } from '../prod-runtime.js';

import { promptNewPassword, selectPromptOutputStream } from './password-prompt.js';

const LOCAL_PROFILE = 'local';
const UI_DIST_INDEX = join(repoRoot(), 'apps', 'command-center', 'ui', 'dist', 'index.html');
const HOSTED_COMMAND_CENTER_BASE = 'https://farmslot.io/cc';

interface HostedGatewayCandidate {
  url: string;
  label: string;
}

function encodeBase64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function lanIPv4s(): string[] {
  const all: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const iface of list ?? []) {
      if (iface.family === 'IPv4' && !iface.internal) all.push(iface.address);
    }
  }
  const isPrivate = (ip: string): boolean =>
    /^10\./.test(ip) || /^192\.168\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
  const privateIps = all.filter(isPrivate);
  return [...new Set(privateIps.length > 0 ? privateIps : all)];
}

// When TLS is active, the wss:// candidates come FIRST: a hosted HTTPS Command
// Center refuses ws:// as mixed content (Chrome 150) and will pick the first
// reachable wss:// candidate, while the ws:// entries remain for an http-origin
// CC or the local UI fallback. Pure (host + IPs injected) so the ordering is unit-testable.
export function buildHostedGatewayCandidates(
  port: number,
  tlsPort: number | null,
  host: string,
  lanIps: string[],
): HostedGatewayCandidate[] {
  const secure: HostedGatewayCandidate[] = tlsPort
    ? [
        { url: `wss://localhost:${tlsPort}/ws`, label: 'Local gateway (TLS)' },
        ...lanIps.map((ip) => ({ url: `wss://${ip}:${tlsPort}/ws`, label: `${host} LAN (TLS)` })),
      ]
    : [];
  return [
    ...secure,
    { url: `ws://localhost:${port}/ws`, label: 'Local gateway' },
    ...lanIps.map((ip) => ({ url: `ws://${ip}:${port}/ws`, label: `${host} LAN` })),
  ];
}

function hostedGatewayCandidates(port: number, tlsPort: number | null): HostedGatewayCandidate[] {
  return buildHostedGatewayCandidates(
    port,
    tlsPort,
    hostname().replace(/\.local$/, ''),
    lanIPv4s(),
  );
}

// Without a token the payload still pre-fills the gateway candidates; the Command
// Center then reuses a token it already stores or asks for one.
function connectPayload(
  port: number,
  token: string | null,
  tlsPort: number | null,
  code?: string,
): string {
  return encodeBase64UrlJson({
    v: 1,
    gateways: hostedGatewayCandidates(port, tlsPort),
    ...(token ? { token } : {}),
    ...(code ? { code } : {}),
  });
}

function hostedCommandCenterUrl(
  port: number,
  token: string | null,
  tlsPort: number | null,
  code?: string,
): string {
  return `${HOSTED_COMMAND_CENTER_BASE}#doctor?connect=${connectPayload(port, token, tlsPort, code)}`;
}

/**
 * The Command Center the gateway itself serves, on its own http:// origin, so its ws://
 * connection is same-origin and no browser refuses it as mixed content.
 */
function sameOriginCommandCenterUrl(port: number, token: string | null, code?: string): string {
  return `http://localhost:${port}#connect=${connectPayload(port, token, null, code)}`;
}

function openUrl(url: string): boolean {
  if (process.platform === 'darwin') {
    return spawnSync('open', [url], { stdio: 'ignore' }).status === 0;
  }
  const opener = process.platform === 'win32' ? 'start' : 'xdg-open';
  return (
    spawnSync(opener, [url], { stdio: 'ignore', shell: process.platform === 'win32' }).status === 0
  );
}

function pidFilePath(): string {
  return pathForStartupFile('gateway.pid');
}

function logFilePath(): string {
  return pathForStartupFile('gateway.log');
}

function nodePidFilePath(): string {
  return pathForStartupFile('node.pid');
}

function nodeLogFilePath(): string {
  return pathForStartupFile('node.log');
}

function readNodePid(): number | null {
  const path = nodePidFilePath();
  if (!existsSync(path)) return null;
  const pid = Number(readFileSync(path, 'utf-8').trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // ESRCH/EPERM both mean "not a process we can signal" — treat as not running.
    return false;
  }
}

// The node.pid file can go stale and the OS can reuse that pid for an unrelated process.
// Before trusting it (skip respawn) or killing it, confirm the pid is actually THIS repo's
// node — its command line runs services/node/dist/index.js (compiled) or
// services/node/src/index.ts (TSX) from repoRoot. Prevents both "won't start because a
// foreign pid looks alive" and "down() kills an unrelated process".
function isLocalNodeProcess(pid: number): boolean {
  const res = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf-8' });
  if (res.status !== 0 || !res.stdout) return false;
  return [compiledEntryPath(repoRoot(), 'node'), sourceEntryPath(repoRoot(), 'node')].some(
    (entry) => res.stdout.includes(entry),
  );
}

/** SIGTERM, wait up to 5s for exit, escalate to SIGKILL — shared by down() and failed boots. */
async function killGracefully(pid: number): Promise<void> {
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // Raced to exit between the liveness check and the signal — nothing to do.
    return;
  }
  for (let i = 0; i < 10 && isAlive(pid); i++) await delay(500);
  if (isAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Exited just now — fine.
    }
  }
}

function readPid(): number | null {
  const path = pidFilePath();
  if (!existsSync(path)) return null;
  const pid = Number(readFileSync(path, 'utf-8').trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** First interactive startup sets the owner's password; subsequent starts reuse its profile. */
export async function ensureLocalCredential(
  port: number,
  readOwnerPassword: () => Promise<string> = promptNewPassword,
  options: { skipLocalNode?: boolean; json?: boolean } = {},
): Promise<GatewayCredential> {
  const pendingSetup = readSetupMarker();
  if (pendingSetup) {
    throw new Error(
      `An interrupted sign-in setup for '${pendingSetup.principalId}' is still pending. Stop every gateway and run \`farmslot auth password --principal ${pendingSetup.principalId}\` to finish setup.`,
    );
  }
  const profile = loadProfiles().gateways[LOCAL_PROFILE];
  const url = port === DEFAULT_GATEWAY_PORT ? DEFAULT_GATEWAY_URL : `ws://localhost:${port}`;
  const runtime = new CredentialStoreRuntime();
  if (profile?.url === url && profile.authMode === 'token' && profile.personSession) {
    const profileAuth = storedProfileCredential(LOCAL_PROFILE, profile);
    if (profileAuth) return profileAuth;
  }
  if (
    profile?.url === url &&
    profile.authMode === 'token' &&
    profile.secret &&
    parseCredentialWire(profile.secret)
  ) {
    const parsed = parseCredentialWire(profile.secret)!;
    const credential = runtime.findCredential(parsed.credentialId);
    const principal = credential ? runtime.findPrincipal(credential.principalId) : undefined;
    if (
      !credential ||
      credential.revokedAt !== null ||
      !verifySecret(parsed.secret, credential.secret) ||
      !principal ||
      principal.subject.type === 'node'
    ) {
      throw new Error(
        'The local profile credential is invalid or revoked. Log in again before starting the gateway.',
      );
    }
    const profileAuth = storedProfileCredential(LOCAL_PROFILE, profile);
    if (profileAuth) return profileAuth;
    throw new Error('The local profile has no usable credential. Sign in again.');
  }
  if (profile?.url === url && (profile.secret || profile.personSession))
    throw new Error(
      'The local profile has an unverified credential. Verify or replace it explicitly before starting a new gateway.',
    );
  if (runtime.isActivated()) {
    throw new Error(
      'A verified local profile is required. Add the local gateway profile and log in with a person pairing code or `farmslot login --password`; for offline recovery, stop every gateway and use `farmslot credential issue --offline`.',
    );
  }
  let promptOut: Pick<NodeJS.WritableStream, 'write'>;
  try {
    promptOut = selectPromptOutputStream({ json: options.json });
  } catch {
    const portFlag = port !== DEFAULT_GATEWAY_PORT ? ` --port ${port}` : '';
    const nodeFlag = options.skipLocalNode ? ' --no-node' : '';
    const fallbackCmd = `farmslot auth password${portFlag}${nodeFlag} --password-stdin`;
    throw new Error(
      options.json
        ? `Sign-in setup with --json requires a TTY on stderr, or stop every gateway and run \`${fallbackCmd}\`.`
        : `Sign-in setup requires a terminal, or stop every gateway and run \`${fallbackCmd}\`.`,
    );
  }
  promptOut.write('Set the password you will use to sign in to Command Center and Companion.\n');
  const password = await readOwnerPassword();
  return (await bootstrapLocalOwner(port, defaultOwnerPrincipalId(), password, options)).credential;
}

/** The first owner is named after the account that runs the gateway. */
export function defaultOwnerPrincipalId(env: NodeJS.ProcessEnv = process.env): string {
  const name = (env.USER ?? env.LOGNAME ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-|-$/gu, '');
  return !name || name === 'local-admin' || name === 'local-node' || name === 'system'
    ? 'owner'
    : name;
}

export interface LocalOwnerBootstrap {
  credential: GatewayCredential;
  profile: string;
  nodeSecretPath?: string;
}

/**
 * Setup in progress, kept beside credentials.json until the node file is published. It is the
 * only authority to resume setup on an activated home, and it names every credential setup
 * issued, so a resume revokes those and nothing else.
 */
export interface LocalSetupMarker {
  version: 1;
  principalId: string;
  ownerGeneration?: number;
  port: number;
  issued: Array<{ id: string; kind: 'cli' | 'node' }>;
  skipLocalNode?: boolean;
}

function setupMarkerPath(): string {
  return join(currentFarmPaths('gateway').config, 'auth-setup.json');
}

function setupLockPath(): string {
  return join(currentFarmPaths('gateway').config, 'auth-setup.lock');
}

/**
 * Serializes offline owner bootstrap across concurrent CLI invocations in the same FARMSLOT_HOME
 * using the kernel-flocked claim helper (`auth-setup.lock` + `auth-setup.lock.lock`). Because the
 * OS kernel releases `flock` automatically on process death, a crash during acquire or reclaim can
 * never leave an unrecoverable claim file behind, and live locks are never moved or unlinked.
 */
export async function withLocalSetupLock<T>(fn: () => Promise<T>): Promise<T> {
  const lockPath = setupLockPath();
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  let owner: InstallClaimOwner | null = null;
  let lastBusyError: Error | null = null;
  for (let attempt = 0; attempt <= 5; attempt += 1) {
    try {
      owner = acquireInstallClaim(lockPath, 'sign-in setup');
      break;
    } catch (error) {
      if (
        error instanceof GatewayServiceError &&
        /is in progress|is starting/i.test(error.message)
      ) {
        lastBusyError = error;
        if (attempt < 5) await delay(20);
        continue;
      }
      throw error;
    }
  }
  if (!owner) {
    throw new Error(
      `Another sign-in setup is already running for this gateway home (${lastBusyError?.message ?? 'lock busy'}). Wait for it to finish and retry.`,
    );
  }
  try {
    return await fn();
  } finally {
    releaseInstallClaim(lockPath, owner);
  }
}

export function readSetupMarker(): LocalSetupMarker | undefined {
  const path = setupMarkerPath();
  if (!existsSync(path)) return undefined;
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (
    typeof value !== 'object' ||
    value === null ||
    !('version' in value) ||
    value.version !== 1 ||
    !('principalId' in value) ||
    typeof value.principalId !== 'string' ||
    !('port' in value) ||
    typeof value.port !== 'number' ||
    !('issued' in value) ||
    !Array.isArray(value.issued) ||
    ('skipLocalNode' in value &&
      value.skipLocalNode !== undefined &&
      typeof value.skipLocalNode !== 'boolean') ||
    ('ownerGeneration' in value &&
      value.ownerGeneration !== undefined &&
      (typeof value.ownerGeneration !== 'number' ||
        !Number.isInteger(value.ownerGeneration) ||
        value.ownerGeneration < 0))
  )
    throw new Error(`Unreadable setup record ${path}. Remove it only after checking credentials.`);
  const issued = value.issued.filter(
    (entry): entry is LocalSetupMarker['issued'][number] =>
      typeof entry === 'object' &&
      entry !== null &&
      typeof entry.id === 'string' &&
      (entry.kind === 'cli' || entry.kind === 'node'),
  );
  const skipLocalNode = 'skipLocalNode' in value && value.skipLocalNode === true;
  const ownerGeneration =
    'ownerGeneration' in value && typeof value.ownerGeneration === 'number'
      ? value.ownerGeneration
      : undefined;
  return {
    version: 1,
    principalId: value.principalId,
    ...(ownerGeneration !== undefined ? { ownerGeneration } : {}),
    port: value.port,
    issued,
    ...(skipLocalNode ? { skipLocalNode: true } : {}),
  };
}

function writeSetupMarker(marker: LocalSetupMarker): void {
  const path = setupMarkerPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const staging = `${path}.${process.pid}.tmp`;
  writeFileSync(staging, `${JSON.stringify(marker, null, 2)}\n`, { mode: 0o600 });
  chmodSync(staging, 0o600);
  renameSync(staging, path);
}

/**
 * Sets up sign-in on this home while every gateway is stopped: the owner gets a password, this CLI
 * a device session, and the local node its own machine-bound credential, so nothing local asks for
 * the password again. A setup record written first and removed last lets a rerun resume after any
 * interruption; each step keeps what verifies and revokes only what setup itself issued.
 */
export async function bootstrapLocalOwner(
  port: number,
  principalId: string,
  password: string,
  options: { skipLocalNode?: boolean } = {},
): Promise<LocalOwnerBootstrap> {
  assertPersonPassword(password);
  if (!principalId || !principalId.trim() || principalId !== principalId.trim()) {
    throw new Error(
      'Owner principal id cannot be empty or have leading/trailing whitespace. Choose a valid id with --principal.',
    );
  }
  return withLocalSetupLock(async () => {
    const runtime = new CredentialStoreRuntime();
    const writer = new CredentialStoreWriter(runtime, true);
    const pending = readSetupMarker();
    if (pending && pending.principalId !== principalId)
      throw new Error(
        `An interrupted setup for '${pending.principalId}' is pending. Rerun with --principal ${pending.principalId}.`,
      );
    // Preserve gateway-only opt-out recorded by an interrupted `up --no-node` unless explicitly overridden.
    const skipLocalNode =
      options.skipLocalNode !== undefined
        ? options.skipLocalNode
        : process.env.FARMSLOT_SKIP_LOCAL_NODE === '1' || pending?.skipLocalNode === true;
    // Validate offline preconditions (no live gateway) and owner eligibility under the store lock
    // BEFORE publishing a new setup marker, so a rejected owner never pins auth-setup.json.
    const store = readCredentialStoreOffline(process.env);
    if (!pending && store.activatedAt !== null)
      throw new Error('Sign-in is already set up on this gateway home.');
    if ((VIRTUAL_PRINCIPAL_IDS as readonly string[]).includes(principalId))
      throw new Error(
        `Principal id '${principalId}' is reserved for a virtual principal. Choose another with --principal.`,
      );
    if (store.retiredPrincipalIds?.includes(principalId))
      throw new Error(
        `Principal '${principalId}' has been retired. Choose another with --principal.`,
      );
    const existing = store.principals.find((principal) => principal.id === principalId);
    if (existing) {
      if (existing.subject.type !== 'person' || !existing.roles.some(isGlobalAdminBinding))
        throw new Error(
          `Principal '${principalId}' exists and is not an admin person. Choose another with --principal.`,
        );
    }
    if (pending && pending.ownerGeneration !== undefined) {
      if (!existing) {
        // A fresh setup records ownerGeneration: 0 BEFORE createPrincipal so a crash after
        // createPrincipal still rejects retirement/reuse; crashing before createPrincipal leaves
        // no principal and no retirement history, so generation 0 may proceed to create it.
        const wasReused = (store.principalIdReuses ?? []).some(
          (entry) => entry.principalId === principalId,
        );
        if (pending.ownerGeneration !== 0 || wasReused) {
          throw new Error(
            `Pending setup owner '${principalId}' (generation ${pending.ownerGeneration}) no longer exists. Inspect credentials and remove auth-setup.json before retrying.`,
          );
        }
      } else {
        const currentGeneration = existing.generation ?? 0;
        if (currentGeneration !== pending.ownerGeneration) {
          throw new Error(
            `Pending setup owner '${principalId}' changed generation (${pending.ownerGeneration} -> ${currentGeneration}). Refusing to update a replacement principal.`,
          );
        }
      }
    }
    // Bind ownerGeneration BEFORE createPrincipal: a pre-existing owner keeps its generation,
    // and a brand-new never-retired principal is always created at generation 0.
    const ownerGeneration = pending?.ownerGeneration ?? (existing ? (existing.generation ?? 0) : 0);
    const marker: LocalSetupMarker = pending
      ? {
          version: 1,
          principalId: pending.principalId,
          ownerGeneration,
          port: pending.port,
          issued: pending.issued,
          ...(skipLocalNode ? { skipLocalNode: true } : {}),
        }
      : {
          version: 1,
          principalId,
          ownerGeneration,
          port,
          issued: [],
          ...(skipLocalNode ? { skipLocalNode: true } : {}),
        };
    writeSetupMarker(marker);
    if (!existing) {
      writer.createPrincipal(
        { type: 'person', displayName: principalId },
        [{ role: 'admin', scope: { kind: 'global' } }],
        principalId,
      );
    }
    const passwordRecord = writer.setPersonPassword(principalId, password, ownerGeneration);
    const credential =
      verifiedLocalProfile(runtime, marker.port, {
        principalId: marker.principalId,
        principalGeneration: passwordRecord.principalGeneration,
      }) ?? (await signInLocalCli(writer, marker));
    const nodeSecretPath = skipLocalNode
      ? (await cleanupUnpublishedStagedNodeCredentials(writer, runtime, marker), undefined)
      : await ensureLocalNodeSecret(writer, runtime, marker);
    rmSync(setupMarkerPath(), { force: true });
    return { credential, profile: LOCAL_PROFILE, nodeSecretPath };
  });
}

/**
 * The saved local login for this port, when its saved proof still verifies: a person refresh
 * token against its live device session, or a service credential against its stored hash.
 * When `expectedOwner` is given (e.g. during setup resume), the verified login must also belong
 * to that exact principal ID and generation.
 */
export function verifiedLocalProfile(
  runtime: CredentialStoreRuntime,
  port: number,
  expectedOwner?: { principalId: string; principalGeneration: number },
): GatewayCredential | undefined {
  const profile = loadProfiles().gateways[LOCAL_PROFILE];
  if (profile?.url !== localGatewayUrl(port)) return undefined;
  const snapshot = runtime.snapshot();
  if (profile.personSession) {
    const parsed = parsePersonSessionToken(profile.personSession.refreshToken, 'fsr');
    const session =
      parsed && parsed.id === profile.personSession.session.id
        ? activePersonSession(snapshot, parsed.id, Date.now())
        : undefined;
    if (!parsed || !session || !verifySecret(parsed.secret, session.refreshSecret))
      return undefined;
    if (
      expectedOwner &&
      (session.principalId !== expectedOwner.principalId ||
        session.principalGeneration !== expectedOwner.principalGeneration)
    )
      return undefined;
  } else {
    const parsed = profile.secret ? parseCredentialWire(profile.secret) : null;
    const record = parsed && runtime.findCredential(parsed.credentialId);
    if (
      !parsed ||
      !record ||
      record.revokedAt !== null ||
      !verifySecret(parsed.secret, record.secret)
    )
      return undefined;
    if (expectedOwner) {
      const principal = snapshot.principals.find((entry) => entry.id === record.principalId);
      if (
        !principal ||
        principal.id !== expectedOwner.principalId ||
        (principal.generation ?? 0) !== expectedOwner.principalGeneration
      )
        return undefined;
    }
  }
  return storedProfileCredential(LOCAL_PROFILE, profile);
}

/** Revokes credentials an earlier attempt issued, then records each new one before it is used. */
function revokeIssued(
  writer: CredentialStoreWriter,
  marker: LocalSetupMarker,
  kind: 'cli' | 'node',
  preserveCredentialId?: string,
): void {
  const active = new Set(
    readCredentialStoreOffline(process.env)
      .credentials.filter((record) => record.revokedAt === null)
      .map((record) => record.id),
  );
  for (const entry of marker.issued)
    if (entry.kind === kind && entry.id !== preserveCredentialId && active.has(entry.id))
      writer.revokeCredential(entry.id);
  marker.issued = marker.issued.filter((entry) => entry.kind !== kind);
  writeSetupMarker(marker);
}

/**
 * Revoke any unpublished staged node credentials recorded in `auth-setup.json` while preserving
 * any node credential already published and verified for this machine (either passed directly or
 * discovered from `installedNodeCredential()` / `node.secret`).
 */
async function cleanupUnpublishedStagedNodeCredentials(
  writer: CredentialStoreWriter,
  runtime: CredentialStoreRuntime,
  marker: LocalSetupMarker,
  verifiedSecret?: string,
): Promise<void> {
  if (!marker.issued.some((entry) => entry.kind === 'node')) return;
  let publishedCredentialId: string | undefined;
  if (verifiedSecret !== undefined) {
    publishedCredentialId = parseCredentialWire(verifiedSecret.trim())?.credentialId;
  } else {
    const machine = hostname().replace(/\.local$/, '');
    const secretPath = join(currentFarmPaths('gateway').config, 'node.secret');
    const installed = await installedNodeCredential();
    if (installed && localNodeSecretValid(installed, runtime, machine)) {
      publishedCredentialId = parseCredentialWire(installed.trim())?.credentialId;
    } else if (existsSync(secretPath)) {
      const fileSecret = readFileSync(secretPath, 'utf8');
      if (localNodeSecretValid(fileSecret, runtime, machine)) {
        publishedCredentialId = parseCredentialWire(fileSecret.trim())?.credentialId;
      }
    }
  }
  revokeIssued(writer, marker, 'node', publishedCredentialId);
}

function reserveCredentialId(store: CredentialStore): string {
  let id = generateCredentialId();
  while (
    store.credentials.some((record) => record.id === id) ||
    store.retiredCredentialIds?.includes(id)
  ) {
    id = generateCredentialId();
  }
  return id;
}

/** A new CLI device session for the setup owner. */
async function signInLocalCli(
  writer: CredentialStoreWriter,
  marker: LocalSetupMarker,
): Promise<GatewayCredential> {
  revokeIssued(writer, marker, 'cli');
  // Journal the planned credential ID in auth-setup.json BEFORE committing issuance so a crash
  // immediately after issueCredential still recognizes and revokes this credential on resume.
  const credentialId = reserveCredentialId(readCredentialStoreOffline(process.env));
  marker.issued.push({ id: credentialId, kind: 'cli' });
  writeSetupMarker(marker);
  const issued = writer.issueCredential(
    marker.principalId,
    'local-cli',
    'issued',
    marker.ownerGeneration,
    { credentialId, requireGlobalAdmin: true },
  );
  // The offline first-owner bootstrap uses the same locked issuer as the gateway.
  // Persist its device authority before boot so a failed daemon start cannot lose the only login.
  const grant = await writer.exchangePersonCredential(issued.secret, {
    deviceName: `CLI on ${hostname()}`.slice(0, 128),
    deviceKind: 'cli',
  });
  const profiles = loadProfiles();
  profiles.gateways[LOCAL_PROFILE] = {
    url: localGatewayUrl(marker.port),
    authMode: 'token',
    personSession: { session: grant.session, refreshToken: grant.refreshToken },
  };
  if (!profiles.active) profiles.active = LOCAL_PROFILE;
  saveProfiles(profiles);
  const credential = storedProfileCredential(LOCAL_PROFILE, loadProfiles().gateways[LOCAL_PROFILE]);
  if (!credential) throw new Error('The local device sign-in could not be saved.');
  return credential;
}

/**
 * Kept where `farmslot up` and farmdev look for the local node credential. A file that verifies
 * stays. Otherwise setup revokes only node credentials it issued itself, refuses when the machine
 * holds others (they may be installed elsewhere or mid-rotation), issues one, and publishes it by
 * rename so no reader sees a partial file, revoking it again if the file cannot be written.
 */
async function ensureLocalNodeSecret(
  writer: CredentialStoreWriter,
  runtime: CredentialStoreRuntime,
  marker: LocalSetupMarker,
): Promise<string | undefined> {
  const machine = hostname().replace(/\.local$/, '');
  const secretPath = join(currentFarmPaths('gateway').config, 'node.secret');
  // An installed node credential outranks the startup file; verify it before skipping provisioning
  // or removing auth-setup.json so an invalid FARMSLOT_NODE_TOKEN never completes broken setup.
  const installed = await installedNodeCredential();
  if (installed) {
    if (!localNodeSecretValid(installed, runtime, machine)) {
      throw new Error(
        `The installed node credential (from FARMSLOT_NODE_TOKEN or the configured node secret file) is invalid for machine '${machine}'. Clear or update FARMSLOT_NODE_TOKEN and rerun setup.`,
      );
    }
    await cleanupUnpublishedStagedNodeCredentials(writer, runtime, marker, installed);
    return undefined;
  }
  if (existsSync(secretPath)) {
    const fileSecret = readFileSync(secretPath, 'utf8');
    if (localNodeSecretValid(fileSecret, runtime, machine)) {
      await cleanupUnpublishedStagedNodeCredentials(writer, runtime, marker, fileSecret);
      return undefined;
    }
  }
  revokeIssued(writer, marker, 'node');
  const store = readCredentialStoreOffline(process.env);
  const nodes = store.principals.filter(
    (principal) => principal.subject.type === 'node' && principal.subject.machine === machine,
  );
  if (nodes.length > 1)
    throw new Error('Consolidate node principals for this machine before starting its local node');
  const existingNode = nodes[0];
  if (existingNode) {
    const others = store.credentials.filter(
      (record) => record.principalId === existingNode.id && record.revokedAt === null,
    );
    if (others.length > 0)
      throw new Error(
        `Node '${existingNode.id}' already has an active credential that this setup did not issue. Install it as ${secretPath}, or revoke it with \`farmslot credential revoke <id> --offline\`, then rerun.`,
      );
  }
  // Journal the planned node credential ID BEFORE committing issuance so a crash between
  // issuance and writing node.secret never treats setup's own credential as foreign.
  const credentialId = reserveCredentialId(store);
  marker.issued.push({ id: credentialId, kind: 'node' });
  writeSetupMarker(marker);
  const issued = writer.issueExclusiveLocalNodeCredential(machine, {
    credentialId,
    displayName: machine,
    ...(existingNode
      ? { expectedPrincipal: { id: existingNode.id, generation: existingNode.generation ?? 0 } }
      : {}),
  });
  const staging = `${secretPath}.${process.pid}.tmp`;
  try {
    writeFileSync(staging, `${issued.secret}\n`, { flag: 'wx', mode: 0o600 });
    chmodSync(staging, 0o600);
    renameSync(staging, secretPath);
  } catch (error) {
    rmSync(staging, { force: true });
    writer.revokeCredential(issued.record.id);
    throw error;
  }
  return secretPath;
}

function localNodeSecretValid(
  value: string,
  runtime: CredentialStoreRuntime,
  machine: string,
): boolean {
  const parsed = parseCredentialWire(value.trim());
  const credential = parsed ? runtime.findCredential(parsed.credentialId) : undefined;
  const principal = credential ? runtime.findPrincipal(credential.principalId) : undefined;
  return Boolean(
    parsed &&
    credential?.revokedAt === null &&
    verifySecret(parsed.secret, credential.secret) &&
    principal?.subject.type === 'node' &&
    principal.subject.machine === machine,
  );
}

/** The node's own install/reconnect resolution, read before the startup cache. */
async function installedNodeCredential(): Promise<string | undefined> {
  const { resolveGatewayCredential } = await import(
    pathToFileURL(join(repoRoot(), 'services/node/src/gateway-credential.ts')).href
  );
  return resolveGatewayCredential(process.env, repoRoot())?.token;
}

function localGatewayUrl(port: number): string {
  return port === DEFAULT_GATEWAY_PORT ? DEFAULT_GATEWAY_URL : `ws://localhost:${port}`;
}

/** The local node has its own machine-bound credential, never the CLI's identity. */
async function localNodeCredential(port: number, credential: GatewayCredential): Promise<string> {
  const machine = hostname().replace(/\.local$/, '');
  const secretPath = join(currentFarmPaths('gateway').config, 'node.secret');
  // Use the node's own install/reconnect resolution before the startup cache.
  // A verified rotation must also survive a later up without the inherited env.
  const installed = await installedNodeCredential();
  if (installed || existsSync(secretPath)) {
    const secret = installed ?? readFileSync(secretPath, 'utf8').trim();
    if (!localNodeSecretValid(secret, new CredentialStoreRuntime(), machine)) {
      throw new Error(
        'The local node credential is invalid. Rotate it with credential issue --principal <node-id>, verify the replacement, and revoke the old credential.',
      );
    }
    if (installed) {
      writeFileSync(secretPath, `${secret}\n`, { mode: 0o600 });
      chmodSync(secretPath, 0o600);
    }
    return secret;
  }
  const client = new GatewayClient({
    url: `ws://localhost:${port}`,
    timeout: 5000,
    credential,
  });
  const listed = await client.call<PrincipalListResult>('principal.list', {});
  const nodes = listed.principals.filter(
    (principal) => principal.subject.type === 'node' && principal.subject.machine === machine,
  );
  if (nodes.length > 1)
    throw new Error('Consolidate node principals for this machine before starting its local node');
  const existing = nodes[0];
  if (existing) {
    const credentials = await client.call<CredentialListResult>('credential.list', {});
    if (credentials.credentials.some((credential) => credential.principalId === existing.id)) {
      throw new Error(
        'This machine already has an active node credential. Install that credential rather than creating a duplicate.',
      );
    }
  }
  const created =
    existing ??
    (
      await client.call<PrincipalCreateResult>('principal.create', {
        subject: { type: 'node', displayName: `node-${machine}`, machine },
        roles: [],
      })
    ).principal;
  const issue = await client.call<CredentialIssueResult>('credential.issue', {
    principalId: created.id,
    displayName: machine,
  });
  try {
    writeFileSync(secretPath, `${issue.secret}\n`, { flag: 'wx', mode: 0o600 });
    chmodSync(secretPath, 0o600);
  } catch (error) {
    await client.call('credential.revoke', { credentialId: issue.credential.id });
    throw error;
  }
  return issue.secret;
}

/** Register/refresh the `local` profile; returns true when it is the active profile. */
function registerLocalProfile(port: number, credential: GatewayCredential): boolean {
  const profiles = loadProfiles();
  const current = profiles.gateways[LOCAL_PROFILE];
  if (credential.personSession && current?.personSession) {
    if (!samePersonSessionAuthority(credential.personSession, current.personSession))
      throw new PersonSessionChangedError();
    // Verification already persisted fresh metadata through the shared controller.
  } else
    profiles.gateways[LOCAL_PROFILE] = {
      url: port === DEFAULT_GATEWAY_PORT ? DEFAULT_GATEWAY_URL : `ws://localhost:${port}`,
      authMode: 'token',
      ...(credential.personSession
        ? { personSession: credential.personSession }
        : { secret: credential.token }),
    };
  // Don't hijack an existing active profile (e.g. a remote gateway the user
  // works against); the printed pair hint targets `local` explicitly instead.
  if (!profiles.active) profiles.active = LOCAL_PROFILE;
  saveProfiles(profiles);
  return profiles.active === LOCAL_PROFILE;
}

function healthOnce(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 1500 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitForHealth(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (await healthOnce(port)) return true;
    await delay(500);
  }
  return false;
}

/**
 * Wait for our spawned gateway to become healthy. Checks child liveness first:
 * if the child died (e.g. EADDRINUSE), a 200 on /health could only come from a
 * foreign process that grabbed the port — never report that as our success.
 */
async function waitForHealthOrExit(
  port: number,
  pid: number,
  timeoutMs: number,
): Promise<'healthy' | 'exited' | 'timeout'> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (!isAlive(pid)) return 'exited';
    if (await healthOnce(port)) return 'healthy';
    await delay(500);
  }
  return 'timeout';
}

/** The up-managed gateway must accept our token — anything else is a broken pairing setup. */
export async function verifyTokenAuth(
  port: number,
  credential: GatewayCredential,
  output: OutputContext,
): Promise<void> {
  const probe = await probeGatewayAuth(`ws://localhost:${port}`, credential);
  if (probe.state === 'authenticated') return;
  if (
    probe.errorCode === 'AUTH_PERSON_SESSION_REQUIRED' ||
    probe.errorCode === 'AUTH_SESSION_ENDED'
  )
    throw Object.assign(
      new Error(
        probe.errorCode === 'AUTH_SESSION_ENDED'
          ? 'The local device sign-in has ended. The gateway is running; use farmslot login local --code <code from a signed-in Command Center or Companion>, then retry farmslot up.'
          : 'The local person login needs a device session. The gateway is running; use farmslot login local --token <credential> or --code <pairing-code>, then retry farmslot up.',
      ),
      { code: probe.errorCode },
    );
  output.error(
    `gateway on :${port} did not accept the local token (auth state: ${probe.state}) — ` +
      `check the local gateway profile and restart: farmslot down && farmslot up`,
  );
  throw new Error(`Local gateway credential verification failed: ${probe.state}`);
}

export async function cleanupFailedGatewayStartup(pid: number, error: unknown): Promise<void> {
  // Keep the healthy owned gateway reachable so another device can issue a login invitation.
  if (
    hasAuthErrorCode(error, 'AUTH_PERSON_SESSION_REQUIRED') ||
    hasAuthErrorCode(error, 'AUTH_SESSION_ENDED')
  )
    return;
  await killGracefully(pid);
  rmSync(pidFilePath(), { force: true });
}

function pairHint(localActive: boolean): string {
  return localActive ? 'farmslot pair' : 'farmslot --gateway local pair';
}

export function writeUpResult(params: {
  output: OutputContext;
  status: 'gateway up' | 'gateway already running';
  pid: number;
  port: number;
  token?: string;
  pairingCode?: string;
  localActive: boolean;
  dashboardBuilt: boolean;
  openBrowser: boolean;
  printConnectUrl: boolean;
  tlsPort: number | null;
  open?: (url: string) => boolean;
}): void {
  // The connect link carries the gateway token, so it only reaches stdout (terminals,
  // agent transcripts, logs) on explicit --print-connect-url; the browser gets it directly.
  // Without TLS a hosted HTTPS page cannot reach ws:// (mixed content), so the link is the
  // Command Center the gateway serves on its own origin; until that UI is built, nothing that
  // could connect exists, so no browser is opened and the build is the next step.
  const sameOrigin = params.tlsPort === null;
  const uiBuildRequired = sameOrigin && !params.dashboardBuilt;
  const hostedDashboard = hostedCommandCenterUrl(params.port, null, params.tlsPort);
  const token = params.token && !parsePersonSessionToken(params.token, 'fsa') ? params.token : null;
  const connectUrl = sameOrigin
    ? sameOriginCommandCenterUrl(params.port, token, params.pairingCode)
    : hostedCommandCenterUrl(params.port, token, params.tlsPort, params.pairingCode);
  const dashboard = sameOrigin ? sameOriginCommandCenterUrl(params.port, null) : hostedDashboard;
  const fallbackDashboard = `http://localhost:${params.port}`;
  if (params.output.json) {
    params.output.writeJson({
      pid: params.pid,
      port: params.port,
      url: `ws://localhost:${params.port}`,
      profile: LOCAL_PROFILE,
      pairCommand: pairHint(params.localActive),
      dashboard: params.dashboardBuilt ? fallbackDashboard : null,
      sameOrigin,
      uiBuildRequired,
      hostedDashboard,
      // The raw token, like the link that carries it, only on --print-connect-url.
      ...(params.printConnectUrl ? { ...(token ? { token } : {}), connectUrl } : {}),
      fallbackDashboard,
      tlsUrl: params.tlsPort ? `wss://localhost:${params.tlsPort}/ws` : null,
    });
    return;
  }

  const opened = params.openBrowser && !uiBuildRequired && (params.open ?? openUrl)(connectUrl);
  params.output.write(`${green(params.status)} ${dim(`pid ${params.pid}`)}\n`);
  params.output.write(`  ${dim('dashboard')}      ${cyan(dashboard)}\n`);
  if (opened) params.output.write(`  ${dim('browser')}        opened the auto-connect link\n`);
  if (uiBuildRequired) {
    params.output.write(
      `  ${yellow('ui not built')}   ${dim(`build the Command Center this gateway serves, then open the dashboard link: yarn --cwd ${repoRoot()} ${UI_BUILD_ARGS.join(' ')}`)}\n`,
    );
  }
  if (params.printConnectUrl) {
    params.output.write(
      `  ${dim('connect url')}    ${cyan(connectUrl)} ${dim(token ? '(contains the gateway token)' : '(sign in separately in this browser)')}\n`,
    );
  } else {
    const portFlag = params.port === DEFAULT_GATEWAY_PORT ? '' : ` --port ${params.port}`;
    params.output.write(
      `  ${dim('connect url')}    ${dim(`run \`farmslot up${portFlag} --print-connect-url\` for the auto-connect link (it contains the gateway token)`)}\n`,
    );
  }
  if (sameOrigin) {
    params.output.write(
      `  ${dim('hosted cc')}      ${cyan(HOSTED_COMMAND_CENTER_BASE)} ${dim('(needs wss://: farmslot certs setup)')}\n`,
    );
  } else if (params.dashboardBuilt) {
    params.output.write(
      `  ${dim('local ui')}       ${cyan(fallbackDashboard)} ${dim('(fallback if your browser blocks the hosted page)')}\n`,
    );
  }
  params.output.write(`  ${dim('gateway')}        ${cyan(`ws://localhost:${params.port}/ws`)}\n`);
  if (params.tlsPort) {
    params.output.write(
      `  ${dim('gateway (TLS)')}  ${cyan(`wss://localhost:${params.tlsPort}/ws`)} ${dim('(hosted HTTPS Command Center)')}\n`,
    );
  }
  params.output.write(
    `  ${dim('next')}           ${bold(pairHint(params.localActive))} ${dim('(pair your phone)')}\n`,
  );
}

// Co-launch a local node so the gateway host is a real, ONLINE node in the fleet and
// local slots get the node's capability layers (device feed, file-watch, resource-watch,
// metrics). It connects over loopback with a node credential. There is no separate
// launchd service, so dev (7801) and prod (7777) each get their own node with no
// cross-gateway conflict. Best-effort: if it can't start, the farm runs degraded, never
// fatal. See ADR-046.
async function startLocalNode(port: number, token: string, output: OutputContext): Promise<void> {
  const existing = readNodePid();
  if (existing && isAlive(existing) && isLocalNodeProcess(existing)) return; // already running
  if (existing) rmSync(nodePidFilePath(), { force: true }); // stale/foreign pid — clear and start fresh

  const node = serviceEntry(repoRoot(), 'node');
  if (!existsSync(node.command) || !existsSync(node.entry)) {
    output.write(
      `${yellow('  local node not started')} ${dim('(node service missing — degraded)')}\n`,
    );
    return;
  }

  const machine = hostname().replace(/\.local$/, '');
  mkdirSync(dirname(nodeLogFilePath()), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(nodePidFilePath()), { recursive: true, mode: 0o700 });
  const logFd = openSync(nodeLogFilePath(), 'a');
  const child = spawn(node.command, node.args, {
    cwd: repoRoot(),
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: {
      ...process.env,
      TSX_TSCONFIG_PATH: join(repoRoot(), 'services', 'node', 'tsconfig.json'),
      GATEWAY_URL: `ws://127.0.0.1:${port}`,
      MACHINE_NAME: machine,
      FARMSLOT_NODE_TOKEN: token,
    },
  });
  closeSync(logFd); // the detached child owns its own dup of the fd now
  if (child.pid === undefined) {
    output.write(`${yellow('  local node failed to spawn')} ${dim('(degraded)')}\n`);
    return;
  }
  writeFileSync(nodePidFilePath(), `${child.pid}\n`);
  child.unref();

  // Soft readiness: confirm it didn't immediately exit (auth/token/crash surfaces here).
  // Full "registered" confirmation is left to the fleet; the node log has the detail.
  await delay(2500);
  if (!isAlive(child.pid)) {
    rmSync(nodePidFilePath(), { force: true });
    output.write(
      `${yellow('  local node exited on startup')} ${dim(`— see ${nodeLogFilePath()} (degraded)`)}\n`,
    );
  }
}

async function up(
  port: number,
  output: OutputContext,
  openBrowser: boolean,
  printConnectUrl: boolean,
  startNode: boolean,
): Promise<void> {
  // TLS is opt-in: present only after `farmslot certs setup`. When it resolves,
  // the gateway also serves wss:// (on tls.port) and the hosted-CC connect payload
  // leads with the wss:// candidate. Absent, everything stays ws:// as before.
  const tls = resolveGatewayTls();

  // Don't silently ignore a half-set env config: without both vars TLS stays off,
  // and the spawned gateway never sees the half-config to teach it, so warn here.
  const tlsCertEnv = process.env.FARMSLOT_GATEWAY_TLS_CERT?.trim();
  const tlsKeyEnv = process.env.FARMSLOT_GATEWAY_TLS_KEY?.trim();
  if (!tls && Boolean(tlsCertEnv) !== Boolean(tlsKeyEnv)) {
    const missing = tlsCertEnv ? 'FARMSLOT_GATEWAY_TLS_KEY' : 'FARMSLOT_GATEWAY_TLS_CERT';
    output.write(
      `${yellow('  gateway TLS half-configured')} ${dim(
        `— ${missing} is not set; serving ws:// only. Set both (or run \`farmslot certs setup\`).`,
      )}\n`,
    );
  }

  const existingPid = readPid();
  if (existingPid && isAlive(existingPid)) {
    if (await waitForHealth(port, 2000)) {
      const credential = await ensureLocalCredential(
        port,
        () => promptNewPassword({ json: output.json }),
        {
          skipLocalNode: !startNode,
          json: output.json,
        },
      );
      await verifyTokenAuth(port, credential, output);
      const localActive = registerLocalProfile(port, credential);
      if (startNode)
        await startLocalNode(port, await localNodeCredential(port, credential), output);
      writeUpResult({
        output,
        status: 'gateway already running',
        pid: existingPid,
        port,
        token: credential.personSession ? undefined : credential.token,
        pairingCode: await startupBrowserInvitation(
          port,
          credential,
          openBrowser || printConnectUrl,
        ),
        localActive,
        dashboardBuilt: existsSync(UI_DIST_INDEX),
        openBrowser,
        printConnectUrl,
        tlsPort: tls?.port ?? null,
      });
      return;
    }
    // Pid alive but our port is not healthy: either a wedged gateway or the OS
    // reused the pid after a crash. Health on the port is the real authority —
    // stop the stale owner and respawn rather than reporting "already running".
    await killGracefully(existingPid);
  }
  if (existingPid) rmSync(pidFilePath(), { force: true }); // stale pidfile from a crash

  // No pidfile of ours owns this port — if something already answers /health
  // there (a dev gateway under tsx watch, another service), spawning would die
  // on EADDRINUSE while the old process keeps answering. Refuse instead of
  // adopting a process we don't manage.
  if (await healthOnce(port)) {
    output.error(
      `port :${port} already serves /health but is not managed by farmslot up — ` +
        `stop that process or pick another port (--port)`,
    );
    process.exit(1);
  }

  // The compiled gateway when its dist/ is current (plain node, no TSX); else the sources.
  const gateway = serviceEntry(repoRoot(), 'gateway');
  if (!existsSync(gateway.command) || !existsSync(gateway.entry)) {
    output.error(
      `cannot start gateway: ${gateway.command} or ${gateway.entry} missing — run install.sh / yarn install in ${repoRoot()}`,
    );
    process.exit(1);
  }

  const credential = await ensureLocalCredential(
    port,
    () => promptNewPassword({ json: output.json }),
    {
      skipLocalNode: !startNode,
      json: output.json,
    },
  );
  mkdirSync(farmslotHome(), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(logFilePath()), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(pidFilePath()), { recursive: true, mode: 0o700 });
  const logFd = openSync(logFilePath(), 'a');
  const child = spawn(gateway.command, gateway.args, {
    cwd: repoRoot(),
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: {
      ...process.env,
      // Its own loader in TSX mode; in either mode what the gateway's children inherit.
      TSX_TSCONFIG_PATH: join(repoRoot(), 'services', 'gateway', 'tsconfig.json'),
      GATEWAY_PORT: String(port),
      GATEWAY_HOST: '0.0.0.0',
      // Hand the gateway the resolved cert so it serves wss:// on tls.port too.
      ...(tls
        ? {
            FARMSLOT_GATEWAY_TLS_CERT: tls.certPath,
            FARMSLOT_GATEWAY_TLS_KEY: tls.keyPath,
            FARMSLOT_GATEWAY_TLS_PORT: String(tls.port),
          }
        : {}),
    },
  });
  closeSync(logFd);
  if (child.pid === undefined) {
    output.error('failed to spawn gateway process');
    process.exit(1);
  }
  writeFileSync(pidFilePath(), `${child.pid}\n`);
  child.unref();

  const boot = await waitForHealthOrExit(port, child.pid, 25_000);
  if (boot !== 'healthy') {
    // Don't leave a half-started daemon + stale pidfile behind (e.g. EADDRINUSE
    // or a boot deadlock that ignores SIGTERM).
    await killGracefully(child.pid);
    rmSync(pidFilePath(), { force: true });
    output.error(
      boot === 'exited'
        ? `gateway exited during startup — see ${logFilePath()}`
        : `gateway did not become healthy on :${port} — see ${logFilePath()}`,
    );
    process.exit(1);
  }
  let localActive: boolean;
  try {
    await verifyTokenAuth(port, credential, output);
    localActive = registerLocalProfile(port, credential);
    if (startNode) await startLocalNode(port, await localNodeCredential(port, credential), output);
  } catch (error) {
    await cleanupFailedGatewayStartup(child.pid, error);
    throw error;
  }

  writeUpResult({
    output,
    status: 'gateway up',
    pid: child.pid,
    port,
    token: credential.personSession ? undefined : credential.token,
    pairingCode: await startupBrowserInvitation(port, credential, openBrowser || printConnectUrl),
    localActive,
    dashboardBuilt: existsSync(UI_DIST_INDEX),
    openBrowser,
    printConnectUrl,
    tlsPort: tls?.port ?? null,
  });
}

async function down(output: OutputContext): Promise<void> {
  // Stop the co-launched local node first (best-effort), then the gateway. Only kill it if
  // the pid is really this repo's node — a stale pidfile could otherwise point at a reused pid.
  const nodePid = readNodePid();
  if (nodePid && isAlive(nodePid) && isLocalNodeProcess(nodePid)) {
    await killGracefully(nodePid);
    output.write(`${red('local node stopped')} ${dim(`pid ${nodePid}`)}\n`);
  }
  rmSync(nodePidFilePath(), { force: true });

  const pid = readPid();
  if (!pid || !isAlive(pid)) {
    rmSync(pidFilePath(), { force: true });
    output.write(`${dim('gateway not running')}\n`);
    return;
  }
  await killGracefully(pid);
  rmSync(pidFilePath(), { force: true });
  output.write(`${red('gateway stopped')} ${dim(`pid ${pid}`)}\n`);
}

export function registerUpCommand(program: Command): void {
  program
    .command('up')
    .description('Start the local gateway + dashboard as a background service')
    .option('--port <port>', 'gateway port', String(DEFAULT_GATEWAY_PORT))
    .option('--no-open', 'print Command Center URLs without opening a browser')
    .option(
      '--print-connect-url',
      'also print the auto-connect Command Center link (contains the gateway token)',
    )
    .option('--no-node', 'do not co-launch the local node (degraded: no device feed/file-watch)')
    .action(
      async (
        opts: { port: string; open?: boolean; node?: boolean; printConnectUrl?: boolean },
        cmd: Command,
      ) => {
        const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
        const startNode = opts.node !== false && process.env.FARMSLOT_SKIP_LOCAL_NODE !== '1';
        await up(
          Number(opts.port),
          output,
          opts.open !== false && !output.json,
          opts.printConnectUrl === true,
          startNode,
        );
      },
    );

  program
    .command('down')
    .description('Stop the local gateway started by farmslot up')
    .action(async (_opts: unknown, cmd: Command) => {
      const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
      await down(output);
    });
}

async function startupBrowserInvitation(
  port: number,
  credential: GatewayCredential,
  requested: boolean,
): Promise<string | undefined> {
  if (!requested || !credential.personSession) return undefined;
  const client = new GatewayClient({ url: `ws://localhost:${port}`, timeout: 5000, credential });
  try {
    const invitation = await client.call<PairingCreateResult>('pairing.create', {
      gatewayUrl: `ws://localhost:${port}`,
      authority: {
        kind: 'existing-principal',
        principalId: credential.personSession.session.principalId,
      },
    });
    return invitation.code;
  } catch (error) {
    if (
      error instanceof GatewayConnectionError ||
      (error instanceof GatewayRpcError && error.code === 'AUTH_FORBIDDEN')
    ) {
      // The daemon remains usable. The opened browser asks for its own sign-in when
      // this caller cannot issue an invitation or a deploy interrupts that optional handoff.
      return undefined;
    }
    throw error;
  }
}

function pathForStartupFile(name: string): string {
  const paths = currentFarmPaths('gateway');
  const root =
    paths.layout === 'legacy'
      ? paths.home
      : name.endsWith('.log')
        ? paths.state.logs
        : paths.state.nodeLink;
  return join(root, name);
}
