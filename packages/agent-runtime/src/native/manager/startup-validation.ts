import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

import {
  type NativeProfileInfo,
  type NativeSessionCreateParams,
  type NativeSessionInfo,
  normalizeNativeSessionEnv,
  normalizeNativeSessionName,
  recordedApprovalMode,
} from '@farmslot/protocol';

import { assertNativeProfileCurrent, requireNativeProfile } from '../account-profiles.js';
import { nativeRunnerDefinitions as adapters } from '../registry.js';
import { hostReviewSandboxAvailable, reviewProcessSandbox } from '../review-sandbox.js';
import {
  nativeWorkerEnvironment,
  type NativeWorkerLaunch,
  nativeWorkerLaunchMatchesDigest,
  type NativeWorkerResumeParams,
  validateNativeWorkerFilesystemPolicy,
} from '../worker-launch.js';

import { snapshotSession } from './conversation-view.js';
import { flushDeltas } from './delta-batch.js';
import { executionContext } from './environment.js';
import { archiveDirectory } from './journal.js';
import { hydrateRecord } from './journal-replay.js';
import { reconcileMissingProcess } from './process-liveness.js';
import type { ManagerState, SessionRecord } from './types.js';
import { assertWorkerAccountSwitch } from './worker-account-switch.js';
import {
  assertWorkerNotCancelled,
  assertWorkerNotContinued,
  upgradeWorkerLaunchDigest,
} from './worker-lifecycle.js';

const exec = promisify(execFile);

const RESERVED_LAUNCH_FIELDS = [
  'runner',
  'cwd',
  'model',
  'mode',
  'profileId',
  'resultSchema',
  'approvalMode',
] as const;

export type NativeRunnerTransport = (typeof adapters)[string];

export async function createdSession(record: SessionRecord): Promise<NativeSessionInfo> {
  if (record.reservationError) throw record.reservationError;
  if (record.workerLeaseError) throw record.workerLeaseError;
  if (record.info.state === 'starting' && record.startup) await record.startup;
  // Failed/closed reservations remain explicit. A retry cannot create a replacement process.
  return snapshotSession(record);
}

function assertReservedLaunchFieldsMatch(
  record: SessionRecord,
  params: NativeSessionCreateParams,
  workerLaunch?: NativeWorkerLaunch,
): void {
  for (const field of RESERVED_LAUNCH_FIELDS) {
    // An omitted standalone policy replays the recorded one, so a reservation made under an
    // older default (ask) stays idempotent. Only an explicit, different mode conflicts.
    const standalonePolicy = field === 'approvalMode' && !workerLaunch;
    if (standalonePolicy && params.approvalMode === undefined) continue;
    const requested = field === 'mode' ? (params.mode ?? 'default') : params[field];
    const recorded = standalonePolicy ? recordedApprovalMode(record.info) : record.info[field];
    if (recorded !== requested)
      throw new Error(`Reserved sessionId launch configuration differs: ${field}`);
  }
  if (!workerLaunch && params.effort !== undefined && record.info.effort !== params.effort)
    throw new Error('Reserved sessionId launch configuration differs: effort');
  const guided = record.info.observableWorkGuidance === true;
  if (params.observableWork !== undefined && params.observableWork !== guided)
    throw new Error('Reserved sessionId launch configuration differs: observableWork');
}

function assertReservedContextMatch(
  record: SessionRecord,
  params: NativeSessionCreateParams,
  workerLaunch?: NativeWorkerLaunch,
): void {
  const digestMismatch = workerLaunch
    ? !record.context.workerLaunchDigest ||
      !nativeWorkerLaunchMatchesDigest(record.context.workerLaunchDigest, workerLaunch)
    : record.context.workerLaunchDigest !== undefined;
  if (digestMismatch)
    throw new Error('Reserved sessionId launch configuration differs: worker launch configuration');
  const profile = params.profileId
    ? requireNativeProfile(params.profileId, params.runner)
    : undefined;
  const normalizedEnv = parseRequestedSessionEnv(params.env, workerLaunch);
  const currentContext = executionContext(workerLaunch, params.runner, profile, normalizedEnv);
  const previousContext = workerLaunch
    ? { ...record.context, workerLaunchDigest: currentContext.workerLaunchDigest }
    : record.context;
  if (JSON.stringify(previousContext) !== JSON.stringify(currentContext))
    throw new Error('Reserved sessionId launch configuration differs: account execution context');
}

export function existingCreation(
  state: ManagerState,
  owner: string,
  params: NativeSessionCreateParams,
  reservedId?: string,
  workerLaunch?: NativeWorkerLaunch,
): SessionRecord | undefined {
  const found = reservedId ? state.sessions.get(reservedId) : undefined;
  if (!found) {
    // A reserved id whose journal run retention archived is never reused for a new session.
    if (reservedId && existsSync(join(archiveDirectory(state), `${reservedId}.journal`)))
      throw new Error('Reserved sessionId belongs to an archived native session');
    return undefined;
  }
  const record = hydrateRecord(state, found);
  if (record.info.ownerPrincipalId !== owner)
    throw new Error('Reserved sessionId belongs to another owner');
  if (record.info.workerLeaseId !== workerLaunch?.leaseId)
    throw new Error('Reserved sessionId belongs to another worker task lease');
  assertReservedLaunchFieldsMatch(record, params, workerLaunch);
  assertReservedContextMatch(record, params, workerLaunch);
  if (workerLaunch) upgradeWorkerLaunchDigest(state, record, workerLaunch);
  return record;
}

export function parseRequestedSessionName(
  name: string | undefined,
  workerLaunch?: NativeWorkerLaunch,
): string | undefined {
  if (name === undefined) return undefined;
  if (workerLaunch)
    throw Object.assign(new Error('Worker sessions do not accept custom names'), {
      code: 'INVALID_PARAMS',
    });
  const parsedName = normalizeNativeSessionName(name);
  if (!parsedName.ok) throw Object.assign(new Error(parsedName.error), { code: 'INVALID_PARAMS' });
  return parsedName.name ?? '';
}

export function parseRequestedSessionEnv(
  env: Record<string, string> | undefined,
  workerLaunch?: NativeWorkerLaunch,
): Record<string, string> | undefined {
  if (env === undefined) return undefined;
  if (workerLaunch)
    throw Object.assign(new Error('Worker sessions do not accept standalone env overrides'), {
      code: 'INVALID_PARAMS',
    });
  const parsedEnv = normalizeNativeSessionEnv(env);
  if (!parsedEnv.ok) throw Object.assign(new Error(parsedEnv.error), { code: 'INVALID_PARAMS' });
  return parsedEnv.env;
}

export async function validateTransportAndWorkspace(
  params: NativeSessionCreateParams,
  workerLaunch?: NativeWorkerLaunch,
): Promise<NativeRunnerTransport> {
  const transport = adapters[params.runner];
  if (!transport) throw new Error(`Runner has no native transport: ${params.runner}`);
  if (
    params.resultSchema &&
    !transport.adapter.capabilities.structuredResultSchemas?.includes(params.resultSchema)
  )
    throw new Error('Native runner does not support the requested structured result schema');
  if (workerLaunch && !transport.supportsWorkers)
    throw new Error('Native worker execution is not supported for this runner');
  if (workerLaunch?.filesystemPolicy && !transport.supportsReadOnlyWorkspace)
    throw new Error('Native runner cannot enforce a read-only source workspace');
  // A profile would give the trial a login from outside its capsule.
  if (workerLaunch?.blind && params.profileId)
    throw new Error('Blind trial workers cannot use a named native account profile');
  if (!isAbsolute(params.cwd) || !(await stat(params.cwd)).isDirectory())
    throw new Error('Native cwd must be an existing absolute directory');
  return transport;
}

async function validateResumeWorkspace(
  previous: SessionRecord,
  params: NativeSessionCreateParams,
  transport: NativeRunnerTransport,
  assertResumeCurrent?: () => void,
  relocation?: NativeWorkerResumeParams['relocation'],
): Promise<void> {
  if (!relocation) {
    if (previous.info.cwd !== params.cwd)
      throw new Error('Resume must preserve the recorded working directory');
    return;
  }
  if (
    !assertResumeCurrent ||
    relocation.fromCwd !== previous.info.cwd ||
    !previous.info.capabilities.resumeAcrossWorkspaces
  )
    throw new Error(
      'Native relocation requires the exact previous workspace and a portable saved session',
    );
  const roots = await Promise.all(
    [previous.info.cwd, params.cwd].map(async (cwd) => {
      const result = await exec(
        'git',
        ['rev-parse', '--path-format=absolute', '--git-common-dir'],
        { cwd, timeout: 10_000 },
      );
      return realpath(result.stdout.trim());
    }),
  );
  if (roots[0] !== roots[1])
    throw new Error('Native relocation requires sibling worktrees of the same repository');
  const unavailable = transport.adapter.workspaceResumeUnavailableReason?.(previous.info.version);
  if (unavailable) throw new Error(unavailable);
}

function assertResumeExecutionContextMatches(
  previous: SessionRecord,
  params: NativeSessionCreateParams,
  transport: NativeRunnerTransport,
  workerLaunch?: NativeWorkerLaunch,
  profile?: NativeProfileInfo,
  accountSwitch?: NativeWorkerResumeParams['accountSwitch'],
): void {
  if (accountSwitch) {
    assertWorkerAccountSwitch(previous, params, accountSwitch, workerLaunch, profile);
    return;
  }
  const currentContext = executionContext(
    workerLaunch,
    params.runner,
    profile,
    undefined,
    previous.context,
  );
  if (
    workerLaunch?.reviewerEnvironmentKeys &&
    (!previous.context.workerLaunchDigest ||
      !nativeWorkerLaunchMatchesDigest(previous.context.workerLaunchDigest, workerLaunch))
  )
    throw new Error('Worker recovery must preserve its reviewer launch identity');
  const { accountSwitchPending: _pendingSwitch, ...previousWithoutSwitch } = previous.context;
  const previousContext = workerLaunch?.reviewerEnvironmentKeys
    ? { ...previousWithoutSwitch, workerLaunchDigest: currentContext.workerLaunchDigest }
    : previousWithoutSwitch;
  const ambientHome =
    (workerLaunch ? nativeWorkerEnvironment(workerLaunch) : process.env).HOME ?? homedir();
  if (
    JSON.stringify(previousContext) !== JSON.stringify(currentContext) &&
    !transport.canResumeExecutionContext?.(previousContext, currentContext, ambientHome)
  )
    throw new Error('Resume must preserve the native account execution context');
}

export function assertNoActiveResumeOwner(state: ManagerState, resumeSessionId?: string): void {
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

export function recheckReservationPreconditions(options: {
  state: ManagerState;
  ownerPrincipalId: string;
  params: NativeSessionCreateParams;
  transport: NativeRunnerTransport;
  profile?: NativeProfileInfo;
  previous?: SessionRecord;
  reservedId?: string;
  workerLaunch?: NativeWorkerLaunch;
  assertResumeCurrent?: () => void;
  accountSwitch?: NativeWorkerResumeParams['accountSwitch'];
}): SessionRecord | undefined {
  const {
    state,
    ownerPrincipalId,
    params,
    transport,
    profile,
    previous,
    reservedId,
    workerLaunch,
    assertResumeCurrent,
    accountSwitch,
  } = options;
  assertResumeCurrent?.();
  if (profile) assertNativeProfileCurrent(profile);
  if (previous)
    assertResumeTargetCurrent(previous, params, transport, workerLaunch, profile, accountSwitch);
  const existing = existingCreation(state, ownerPrincipalId, params, reservedId, workerLaunch);
  if (existing) return existing;
  if (reservedId && workerLaunch) assertWorkerNotCancelled(state, reservedId);
  if (workerLaunch && previous) assertWorkerNotContinued(state, previous.info.id);
  assertNoActiveResumeOwner(state, params.resumeSessionId);
  return undefined;
}

export function assertResumeTargetCurrent(
  previous: SessionRecord,
  params: NativeSessionCreateParams,
  transport: NativeRunnerTransport,
  workerLaunch?: NativeWorkerLaunch,
  profile?: NativeProfileInfo,
  accountSwitch?: NativeWorkerResumeParams['accountSwitch'],
): void {
  if (previous.configuring)
    throw Object.assign(
      new Error('Wait for the profile switch to finish before resuming this session'),
      { code: 'NATIVE_SESSION_BUSY' },
    );
  if (!['closed', 'failed'].includes(previous.info.state))
    throw new Error('Close the current native input owner before resuming');
  assertResumeExecutionContextMatches(
    previous,
    params,
    transport,
    workerLaunch,
    profile,
    accountSwitch,
  );
}

export async function resolveResumePrevious(
  state: ManagerState,
  ownerPrincipalId: string,
  params: NativeSessionCreateParams,
  transport: NativeRunnerTransport,
  workerLaunch?: NativeWorkerLaunch,
  profile?: NativeProfileInfo,
  assertResumeCurrent?: () => void,
  relocation?: NativeWorkerResumeParams['relocation'],
  accountSwitch?: NativeWorkerResumeParams['accountSwitch'],
): Promise<SessionRecord> {
  const matches = [...state.sessions.values()]
    .reverse()
    .filter(
      (record) =>
        record.info.nativeSessionId === params.resumeSessionId &&
        record.info.runner === params.runner,
    );
  // Replay order cannot tell the worker journal from its standalone continuation.
  const previous = workerLaunch
    ? matches.find(
        ({ info, context }) =>
          info.workerManaged &&
          !context.continuedFrom &&
          ('sessionId' in params
            ? info.id === params.sessionId
            : info.workerLeaseId === workerLaunch.leaseId),
      )
    : (matches.find(
        (record) =>
          record.context.continuedFrom && record.info.ownerPrincipalId === ownerPrincipalId,
      ) ?? matches[0]);
  if (!previous || previous.info.ownerPrincipalId !== ownerPrincipalId)
    throw new Error('Resume requires an owned native session');
  flushDeltas(previous);
  // A resume continues the saved history, so a dormant session is replayed first.
  hydrateRecord(state, previous);
  if (previous.info.workerManaged && !workerLaunch)
    throw new Error('Worker recovery requires pinned worker controls');
  reconcileMissingProcess(state, previous);
  if (previous.configuring)
    throw Object.assign(
      new Error('Wait for the profile switch to finish before resuming this session'),
      { code: 'NATIVE_SESSION_BUSY' },
    );
  const unavailable = transport.adapter.resumeUnavailableReason?.(previous.info.version);
  if (unavailable) throw new Error(unavailable);
  if (!['closed', 'failed'].includes(previous.info.state))
    throw new Error('Close the current native input owner before resuming');
  if (previous.info.processPid && !previous.info.processStopped)
    throw new Error('Native process cleanup is unconfirmed; recovery is blocked');
  if (previous.context.workerLaunchDigest && !workerLaunch)
    throw new Error('Worker recovery requires its recorded launch configuration');
  if (previous.info.workerLeaseId !== workerLaunch?.leaseId)
    throw new Error('Worker recovery must preserve its task lease');
  assertResumeExecutionContextMatches(
    previous,
    params,
    transport,
    workerLaunch,
    profile,
    accountSwitch,
  );
  await validateResumeWorkspace(previous, params, transport, assertResumeCurrent, relocation);
  return previous;
}

export async function resolveFilesystemProtection(
  state: Pick<ManagerState, 'root'>,
  params: NativeSessionCreateParams,
  transport: NativeRunnerTransport,
  resolvedVersion: string,
  environment: NodeJS.ProcessEnv,
  workerLaunch?: NativeWorkerLaunch,
): Promise<{
  filesystemPolicy: NativeWorkerLaunch['filesystemPolicy'];
  hostProtection: Awaited<ReturnType<typeof reviewProcessSandbox>> | undefined;
}> {
  let filesystemPolicy = workerLaunch?.filesystemPolicy;
  if (!filesystemPolicy) return { filesystemPolicy: undefined, hostProtection: undefined };
  const unsupported = transport.adapter.filesystemPolicyUnavailableReason?.(resolvedVersion);
  if (
    unsupported ||
    (!transport.adapter.filesystemPolicyUnavailableReason && !hostReviewSandboxAvailable())
  )
    throw new Error(unsupported ?? 'Native runner cannot enforce filesystem policy');
  filesystemPolicy = validateNativeWorkerFilesystemPolicy({
    readOnlyRoots: await Promise.all(
      [...filesystemPolicy.readOnlyRoots, state.root].map((root) => realpath(root)),
    ),
    writableRoots: await Promise.all(filesystemPolicy.writableRoots.map((root) => realpath(root))),
  });
  if (!filesystemPolicy.readOnlyRoots.includes(await realpath(params.cwd)))
    throw new Error('Native worker cwd must be an explicit read-only source root');
  if (
    !transport.adapter.filesystemPolicyUnavailableReason &&
    existsSync(join(params.cwd, '.git'))
  ) {
    const gitDirectory = await exec(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { cwd: params.cwd, timeout: 10_000 },
    );
    filesystemPolicy.readOnlyRoots.push(await realpath(gitDirectory.stdout.trim()));
  }
  if (workerLaunch?.safetyTier !== 'sandboxed')
    throw new Error('Read-only native workers require sandboxed execution');
  const hostProtection = !transport.adapter.filesystemPolicyUnavailableReason
    ? await reviewProcessSandbox(
        filesystemPolicy,
        transport.reviewRuntimeRoots?.(environment) ?? [],
        transport.reviewConfigurationRoots?.(params.cwd) ?? [],
        transport.reviewRuntimeAccess?.(environment),
      )
    : undefined;
  return { filesystemPolicy, hostProtection };
}
