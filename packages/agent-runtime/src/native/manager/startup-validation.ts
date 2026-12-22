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

import { requireNativeProfile } from '../account-profiles.js';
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
import { executionContext } from './environment.js';
import { archiveDirectory } from './journal.js';
import { hydrateRecord } from './journal-replay.js';
import { reconcileMissingProcess } from './process-liveness.js';
import type { ManagerState, SessionRecord } from './types.js';
import { upgradeWorkerLaunchDigest } from './worker-lifecycle.js';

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

/** Settings that would give a blind trial worker a login or a sandbox from outside its capsule. */
function assertBlindLaunchSupported(
  params: NativeSessionCreateParams,
  transport: NativeRunnerTransport,
  { blind, safetyTier }: NativeWorkerLaunch,
): void {
  if (params.profileId)
    throw new Error('Blind trial workers cannot use a named native account profile');
  if (blind?.seatbelt && transport.ownSandboxTiers?.includes(safetyTier))
    throw new Error(
      `${params.runner} applies its own sandbox in the ${safetyTier} tier, which cannot nest in the blind trial sandbox`,
    );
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
  if (workerLaunch?.blind) assertBlindLaunchSupported(params, transport, workerLaunch);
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
): void {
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
  const previousContext = workerLaunch?.reviewerEnvironmentKeys
    ? { ...previous.context, workerLaunchDigest: currentContext.workerLaunchDigest }
    : previous.context;
  const ambientHome =
    (workerLaunch ? nativeWorkerEnvironment(workerLaunch) : process.env).HOME ?? homedir();
  if (
    JSON.stringify(previousContext) !== JSON.stringify(currentContext) &&
    !transport.canResumeExecutionContext?.(previousContext, currentContext, ambientHome)
  )
    throw new Error('Resume must preserve the native account execution context');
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
  // A resume continues the saved history, so a dormant session is replayed first.
  hydrateRecord(state, previous);
  if (previous.info.workerManaged && !workerLaunch)
    throw new Error('Worker recovery requires pinned worker controls');
  reconcileMissingProcess(state, previous);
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
  assertResumeExecutionContextMatches(previous, params, transport, workerLaunch, profile);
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
