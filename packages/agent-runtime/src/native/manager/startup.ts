import { existsSync } from 'node:fs';
import { join } from 'node:path';

import type {
  NativeProfileInfo,
  NativeSessionCreateParams,
  NativeSessionEnsureParams,
  NativeSessionInfo,
  NativeSessionRequester,
} from '@farmslot/protocol';

import {
  assertNativeProfileCurrent,
  nativeProfileEnvironment,
  requireNativeProfile,
} from '../account-profiles.js';
import { assertBlindLogin, prepareBlindBoundary } from '../blind-boundary.js';
import { discoverAdapterSkills } from '../commands.js';
import type { WorkerContinuation } from '../ipc-decoders.js';
import type { NativeWorkerLaunch, NativeWorkerResumeParams } from '../worker-launch.js';

import { admit } from './admission.js';
import { snapshotSession } from './conversation-view.js';
import {
  executionContext,
  resolveBaseEnvironment,
  resolveNativeExecutable,
} from './environment.js';
import { sessionRecord } from './journal.js';
import { ownedRecord } from './process-liveness.js';
import { launchAdapter } from './startup-launch.js';
import {
  buildInitialSessionInfo,
  buildRunnerEnvironment,
  reserveSessionRecord,
  resolveSessionName,
} from './startup-record.js';
import {
  createdSession,
  existingCreation,
  type NativeRunnerTransport,
  parseRequestedSessionEnv,
  parseRequestedSessionName,
  resolveFilesystemProtection,
  resolveResumePrevious,
  validateTransportAndWorkspace,
} from './startup-validation.js';
import { type ManagerState, type SessionRecord, UUID_PATTERN } from './types.js';
import {
  assertWorkerLease,
  assertWorkerNotCancelled,
  assertWorkerNotContinued,
  resumeCancellationPath,
} from './worker-lifecycle.js';

interface StartSessionOptions {
  state: ManagerState;
  ownerPrincipalId: string;
  params: NativeSessionCreateParams;
  reservedId?: string;
  continuation?: { continuedFrom: string; continuedHome?: string; nativeSessionHasInput?: boolean };
  workerLaunch?: NativeWorkerLaunch;
  assertResumeCurrent?: () => void;
  relocation?: NativeWorkerResumeParams['relocation'];
  requester?: NativeSessionRequester;
  trustedExecutable?: string;
  sessionEnvironmentOverrides?: Readonly<Record<string, string>>;
}

async function resolveLaunchRuntime(options: {
  state: ManagerState;
  ownerPrincipalId: string;
  params: NativeSessionCreateParams;
  transport: NativeRunnerTransport;
  previous?: SessionRecord;
  profile?: NativeProfileInfo;
  workerLaunch?: NativeWorkerLaunch;
  relocation?: NativeWorkerResumeParams['relocation'];
  trustedExecutable?: string;
  sessionEnvironmentOverrides?: Readonly<Record<string, string>>;
  standaloneEnv?: Readonly<Record<string, string>>;
}) {
  const {
    state,
    ownerPrincipalId,
    params,
    transport,
    previous,
    profile,
    workerLaunch,
    relocation,
    trustedExecutable,
    sessionEnvironmentOverrides,
    standaloneEnv,
  } = options;
  const baseEnvironment = resolveBaseEnvironment(workerLaunch, sessionEnvironmentOverrides);
  const blind = workerLaunch?.blind && (await prepareBlindBoundary(workerLaunch.blind));
  const environment = profile
    ? nativeProfileEnvironment(profile, baseEnvironment)
    : (blind?.environment(baseEnvironment) ?? baseEnvironment);
  if (workerLaunch?.blind)
    await assertBlindLogin(workerLaunch.blind, environment, params.runner, state.executionNodeId);
  const resolved = await resolveNativeExecutable(
    workerLaunch?.executable ?? trustedExecutable ?? transport.binary,
    params.cwd,
    environment,
  );
  if (
    previous &&
    workerLaunch?.reviewerEnvironmentKeys &&
    (previous.info.executable !== resolved.executable || previous.info.version !== resolved.version)
  )
    throw new Error('Reviewer recovery must preserve the resolved runner binary');
  const unavailable = transport.adapter.resumeUnavailableReason?.(resolved.version);
  if (params.resumeSessionId && unavailable) throw new Error(unavailable);
  const { filesystemPolicy, hostProtection } = await resolveFilesystemProtection(
    state,
    params,
    transport,
    resolved.version,
    environment,
    workerLaunch,
  );
  if (relocation) {
    const workspaceUnavailable = transport.adapter.workspaceResumeUnavailableReason?.(
      resolved.version,
    );
    if (workspaceUnavailable) throw new Error(workspaceUnavailable);
  }
  const launchEnvironment = buildRunnerEnvironment(
    resolved.executable,
    environment,
    transport,
    hostProtection,
    workerLaunch,
    standaloneEnv,
    profile,
  );
  // Again, last: the runner's directory and project tools were just put ahead of the stand-ins.
  const runnerEnvironment = blind?.environment(launchEnvironment) ?? launchEnvironment;
  if (filesystemPolicy)
    transport.trustWorkspace?.(params.cwd, runnerEnvironment, ownerPrincipalId, {
      executable: resolved.executable,
      processSandbox: hostProtection?.sandbox,
      inspectionCwd: hostProtection?.temporaryDirectory,
    });
  return {
    resolved,
    filesystemPolicy,
    processSandbox: hostProtection?.sandbox ?? blind?.processSandbox,
    runnerEnvironment,
  };
}

function assertNoActiveResumeOwner(state: ManagerState, resumeSessionId?: string): void {
  // Reserve before starting the child, so simultaneous resume calls cannot create two input owners.
  if (
    resumeSessionId &&
    [...state.sessions.values()].some(
      (record) =>
        record.info.nativeSessionId === resumeSessionId &&
        !['closed', 'failed'].includes(record.info.state),
    )
  )
    throw new Error('Native session already has an input owner');
}

function validateInitialSessionOptions(
  state: ManagerState,
  params: NativeSessionCreateParams,
  workerLaunch?: NativeWorkerLaunch,
) {
  if (workerLaunch && params.approvalMode !== undefined)
    throw new Error('Workers retain their launch approval policy');
  const requestedName = parseRequestedSessionName(params.name, workerLaunch);
  const requestedEnv = parseRequestedSessionEnv(params.env, workerLaunch);
  const profile = params.profileId
    ? requireNativeProfile(params.profileId, params.runner)
    : undefined;
  if (profile && params.accountContextId !== profile.accountContextId)
    throw new Error('Native account profile changed; select its current account binding');
  if (params.executionNodeId !== undefined && params.executionNodeId !== state.executionNodeId)
    throw new Error('Native session targets another execution node');
  return { requestedName, requestedEnv, profile };
}

function prepareSessionLaunchParams(
  info: NativeSessionInfo,
  options: StartSessionOptions,
  previous: SessionRecord | undefined,
): NativeSessionCreateParams {
  if (options.continuation) info.nativeSessionHasInput = options.continuation.nativeSessionHasInput;
  if (options.workerLaunch) return options.params;
  const requested =
    'safeReadRoots' in options.params && Array.isArray(options.params.safeReadRoots)
      ? options.params.safeReadRoots
      : undefined;
  const roots = requested?.length
    ? [...requested]
    : previous?.info.safeReadRoots?.length
      ? [...previous.info.safeReadRoots]
      : undefined;
  if (!roots) return options.params;
  info.safeReadRoots = roots;
  return Object.assign({}, options.params, { safeReadRoots: roots });
}

async function startSession(options: StartSessionOptions): Promise<NativeSessionInfo> {
  const {
    state,
    ownerPrincipalId,
    params,
    reservedId,
    workerLaunch,
    assertResumeCurrent,
    relocation,
  } = options;
  assertResumeCurrent?.();
  const { requestedName, requestedEnv, profile } = validateInitialSessionOptions(
    state,
    params,
    workerLaunch,
  );
  if (reservedId !== undefined) {
    const existing = existingCreation(state, ownerPrincipalId, params, reservedId, workerLaunch);
    if (existing) return createdSession(existing);
    if (workerLaunch) assertWorkerNotCancelled(state, reservedId);
  }
  const transport = await validateTransportAndWorkspace(params, workerLaunch);
  const previous =
    params.resumeSessionId && !options.continuation
      ? await resolveResumePrevious(
          state,
          ownerPrincipalId,
          params,
          transport,
          workerLaunch,
          profile,
          assertResumeCurrent,
          relocation,
        )
      : undefined;
  const continuation = options.continuation ?? previous?.context;
  const continuedHome = continuation?.continuedHome;
  const mode = params.mode ?? previous?.info.mode ?? 'default';
  if (!transport.adapter.capabilities.modes.includes(mode))
    throw new Error('Native runner does not support this interaction mode');
  const { resolved, filesystemPolicy, processSandbox, runnerEnvironment } =
    await resolveLaunchRuntime({
      state,
      ownerPrincipalId,
      params,
      transport,
      previous,
      profile,
      workerLaunch,
      relocation,
      trustedExecutable: options.trustedExecutable,
      sessionEnvironmentOverrides: continuedHome
        ? { CODEX_HOME: continuedHome }
        : options.sessionEnvironmentOverrides,
      standaloneEnv: requestedEnv,
    });
  // Validation above awaits filesystem/process probes. Recheck synchronously before reservation.
  assertResumeCurrent?.();
  if (profile) assertNativeProfileCurrent(profile);
  const existing = existingCreation(state, ownerPrincipalId, params, reservedId, workerLaunch);
  if (existing) return createdSession(existing);
  if (reservedId && workerLaunch) assertWorkerNotCancelled(state, reservedId);
  if (workerLaunch && previous) assertWorkerNotContinued(state, previous.info.id);
  assertNoActiveResumeOwner(state, params.resumeSessionId);
  const effort = workerLaunch
    ? workerLaunch.effort
    : (params.effort ?? previous?.info.effort ?? transport.defaultEffort);
  const sessionName = resolveSessionName(
    state,
    ownerPrincipalId,
    requestedName,
    previous,
    workerLaunch,
  );
  const discoveredSkills = discoverAdapterSkills(transport.adapter.skillDiscovery, {
    cwd: params.cwd,
    env: runnerEnvironment,
    readOnly: !!filesystemPolicy,
    standalone: !workerLaunch,
  });
  const info = buildInitialSessionInfo({
    state,
    ownerPrincipalId,
    params,
    transport,
    resolved,
    mode,
    effort,
    sessionName,
    discoveredSkills,
    reservedId,
    previous,
    profile,
    workerLaunch,
    requester: options.requester,
  });
  const launchParams = prepareSessionLaunchParams(info, options, previous);
  const record = reserveSessionRecord(
    state,
    info,
    executionContext(workerLaunch, params.runner, profile, requestedEnv, continuation),
    discoveredSkills,
    previous,
  );
  return launchAdapter({
    state,
    record,
    params: launchParams,
    transport,
    resolved,
    mode,
    effort,
    discoveredSkills,
    runnerEnvironment,
    filesystemPolicy,
    processSandbox,
    profile,
    workerLaunch,
  });
}

export function createSession(
  state: ManagerState,
  owner: string,
  params: NativeSessionCreateParams,
  workerLaunch?: NativeWorkerLaunch,
  requester?: NativeSessionRequester,
  trustedExecutable?: string,
  /** Throws once the caller gave up; the last check is in the same tick as the reservation. */
  assertResumeCurrent?: () => void,
): Promise<NativeSessionInfo> {
  return admit(state, () =>
    startSession({
      state,
      ownerPrincipalId: owner,
      params,
      workerLaunch,
      requester,
      trustedExecutable,
      assertResumeCurrent,
    }),
  );
}

export async function ensureSession(
  state: ManagerState,
  owner: string,
  params: NativeSessionEnsureParams,
  workerLaunch?: NativeWorkerLaunch,
  requester?: NativeSessionRequester,
  trustedExecutable?: string,
  sessionEnvironmentOverrides?: Readonly<Record<string, string>>,
): Promise<NativeSessionInfo> {
  if (typeof params.sessionId !== 'string' || !UUID_PATTERN.test(params.sessionId))
    throw new Error('Reserved sessionId must be a lowercase UUID');
  if ('resumeSessionId' in params && params.resumeSessionId !== undefined)
    throw new Error('Reserved sessionId is for initial creation, not resume');
  return admit(state, () =>
    startSession({
      state,
      ownerPrincipalId: owner,
      params,
      reservedId: params.sessionId,
      workerLaunch,
      requester,
      trustedExecutable,
      sessionEnvironmentOverrides,
    }),
  );
}

/** Create one standalone journal per worker and owner, then resume it on repeat opens. */
export function continueWorkerSession(
  state: ManagerState,
  { owner, requester, source }: WorkerContinuation,
) {
  return admit(state, async () => {
    const { workerOwner, sessionId, generation, leaseId, runner, runnerSessionId, stateDirectory } =
      source;
    const record = sessionRecord(state, workerOwner, sessionId);
    const info = record.info;
    if (record.context.blindCapsule)
      throw new Error('A blind trial worker cannot continue as a chat outside its capsule');
    const currentChat = () => {
      if (
        state.sessions.get(sessionId) !== record ||
        !info.workerManaged ||
        info.generation !== generation ||
        info.workerLeaseId !== leaseId ||
        info.runner !== runner ||
        info.nativeSessionId !== runnerSessionId ||
        info.executionNodeId !== state.executionNodeId ||
        !snapshotSession(record).capabilities.resume ||
        info.state !== 'closed' ||
        info.processStopped !== true
      )
        throw new Error('Continuation requires the exact closed worker and confirmed process stop');
      let chat: SessionRecord | undefined;
      for (const other of state.sessions.values()) {
        if (other === record || other.info.nativeSessionId !== runnerSessionId) continue;
        if (
          other.info.workerManaged ||
          other.info.ownerPrincipalId !== owner ||
          !other.info.processStopped
        )
          throw new Error('Close the current native input owner before resuming');
        if (chat || other.context.continuedFrom !== sessionId || other.info.runner !== runner)
          throw new Error('Cannot identify a unique worker continuation');
        chat = other;
      }
      return chat;
    };
    const existing = currentChat();
    const assertResumeCurrent = () => {
      if (currentChat() !== existing) throw new Error('Worker continuation changed during startup');
    };
    let codexHome: string | undefined;
    if (runner === 'codex' && !info.profileId) {
      if (!stateDirectory) throw new Error('Worker account directory is unavailable');
      codexHome = join(stateDirectory, 'codex-home');
      if (!existsSync(join(codexHome, 'config.toml')))
        throw new Error('Worker account configuration is unavailable');
    }
    const session = await startSession({
      state,
      ownerPrincipalId: owner,
      requester,
      continuation: existing
        ? undefined
        : {
            continuedFrom: sessionId,
            continuedHome: codexHome,
            nativeSessionHasInput: info.nativeSessionHasInput,
          },
      assertResumeCurrent,
      trustedExecutable: info.executable,
      params: {
        runner,
        cwd: info.cwd,
        resumeSessionId: runnerSessionId,
        model: info.model,
        effort: info.effort,
        profileId: info.profileId,
        accountContextId: info.accountContextId,
        approvalMode: 'ask',
      },
    });
    return { ...session, reused: Boolean(existing) };
  });
}

export function resumeWorkerSession(
  state: ManagerState,
  owner: string,
  params: NativeWorkerResumeParams,
  launch: NativeWorkerLaunch,
): Promise<NativeSessionInfo> {
  const assertCurrent = () => {
    assertWorkerLease(state, owner, params.sessionId, params.generation, launch.leaseId, true);
    const record = ownedRecord(state, owner, params.sessionId);
    if (record.info.nativeSessionId !== params.resumeSessionId)
      throw new Error('Worker recovery must preserve its recorded session identity');
    if (
      existsSync(resumeCancellationPath(state, params.sessionId, launch.leaseId, params.commandId))
    )
      throw new Error('Native worker recovery operation was cancelled before launch');
  };
  return admit(state, () =>
    startSession({
      state,
      ownerPrincipalId: owner,
      params,
      workerLaunch: launch,
      assertResumeCurrent: assertCurrent,
      relocation: params.relocation,
    }),
  );
}
