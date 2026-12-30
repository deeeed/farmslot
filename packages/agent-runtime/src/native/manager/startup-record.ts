import { randomUUID } from 'node:crypto';

import {
  DEFAULT_STANDALONE_APPROVAL_MODE,
  type NativeProfileInfo,
  type NativeSessionAdvertisedCommand,
  type NativeSessionCreateParams,
  type NativeSessionInfo,
  type NativeSessionRequester,
  normalizeNativeSessionInstructions,
  recordedApprovalMode,
} from '@farmslot/protocol';

import { mergeAdvertisedCommands } from '../commands.js';
import { effectiveModelQuestions } from '../model-questions.js';
import { observableWorkGuidance, sessionInstructions } from '../observable-work-rule.js';
import { NativeWorkerHistory } from '../worker-history.js';
import { type NativeWorkerLaunch, nativeWorkerProjectToolsFirst } from '../worker-launch.js';
import { discoverWorkspaceInstructions } from '../workspace-files.js';

import { applyStandaloneSessionEnv, nativeEnvironment } from './environment.js';
import { persistRecord } from './journal.js';
import { assertUniqueActiveName, findActiveSessionByName } from './session-control.js';
import type { NativeRunnerTransport, resolveFilesystemProtection } from './startup-validation.js';
import { type ManagerState, NativeCommandReceipts, type SessionRecord } from './types.js';

function resolveAccountContextId(
  state: Pick<ManagerState, 'executionNodeId'>,
  ownerPrincipalId: string,
  profile?: NativeProfileInfo,
): string {
  if (profile) return profile.accountContextId;
  return state.executionNodeId === 'local'
    ? `native-local:${ownerPrincipalId}`
    : `native-node:${JSON.stringify([state.executionNodeId, ownerPrincipalId])}`;
}

function resolveRequesterFields(
  previous?: SessionRecord,
  requester?: NativeSessionRequester,
): Partial<Pick<NativeSessionInfo, 'requestedByPrincipalId' | 'requestedByPrincipalGeneration'>> {
  if (previous) {
    return {
      requestedByPrincipalId: previous.info.requestedByPrincipalId,
      requestedByPrincipalGeneration: previous.info.requestedByPrincipalGeneration,
    };
  }
  if (requester) {
    return {
      requestedByPrincipalId: requester.principalId,
      requestedByPrincipalGeneration: requester.principalGeneration,
    };
  }
  return {};
}

/** Kept until the resume has started: one that fails is tried again, also by a later host. */
function untilResumed(
  previous: SessionRecord | undefined,
): Pick<NativeSessionInfo, 'resumesOnInput' | 'hostStoppedAt'> {
  const { resumesOnInput, hostStoppedAt } = previous?.info ?? {};
  return {
    ...(resumesOnInput ? { resumesOnInput: true as const } : {}),
    ...(hostStoppedAt ? { hostStoppedAt } : {}),
  };
}

/** What a resumed session keeps of its earlier turns. */
function carriedTurnFacts({
  lastTurnStartedAt,
  lastTurnEndedAt,
  createdPrs,
}: Partial<NativeSessionInfo> = {}): Partial<NativeSessionInfo> {
  return {
    ...(lastTurnStartedAt ? { lastTurnStartedAt } : {}),
    ...(lastTurnEndedAt ? { lastTurnEndedAt } : {}),
    ...(createdPrs ? { createdPrs } : {}),
  };
}

export function buildInitialSessionInfo(options: {
  state: ManagerState;
  ownerPrincipalId: string;
  params: NativeSessionCreateParams;
  transport: NativeRunnerTransport;
  resolved: { executable: string; version: string };
  mode: NativeSessionInfo['mode'];
  effort: string | undefined;
  sessionName: string | undefined;
  discoveredSkills: NativeSessionAdvertisedCommand[];
  reservedId?: string;
  previous?: SessionRecord;
  profile?: NativeProfileInfo;
  workerLaunch?: NativeWorkerLaunch;
  requester?: NativeSessionRequester;
}): NativeSessionInfo {
  const {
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
    requester,
  } = options;
  const guidance = workerLaunch ? {} : observableWorkGuidance(params, previous?.info);
  const instructions = normalizeNativeSessionInstructions({
    // Every launch appends its own text, a resume included, so an earlier one is never kept.
    systemPrompt: sessionInstructions(discoveredSkills, guidance),
    ...discoverWorkspaceInstructions(params.cwd),
  });
  return {
    ...(previous?.info.contextCompactions &&
    previous.info.nativeSessionId === params.resumeSessionId
      ? { contextCompactions: structuredClone(previous.info.contextCompactions) }
      : {}),
    ...carriedTurnFacts(previous?.info),
    id: previous?.info.id ?? reservedId ?? randomUUID(),
    ...(sessionName ? { name: sessionName } : {}),
    generation: randomUUID(),
    hostPid: process.pid,
    runner: params.runner,
    nativeSessionId: params.resumeSessionId ?? '',
    ...(previous
      ? { nativeSessionHasInput: previous.info.nativeSessionHasInput }
      : params.runner === 'codex'
        ? { nativeSessionHasInput: false }
        : {}),
    ownerPrincipalId,
    ...resolveRequesterFields(previous, requester),
    executionNodeId: state.executionNodeId,
    accountContextId: resolveAccountContextId(state, ownerPrincipalId, profile),
    ...(profile ? { profileId: profile.id } : {}),
    cwd: params.cwd,
    ...resolved,
    model: params.model ?? previous?.info.model,
    mode,
    ...(!workerLaunch
      ? {
          approvalMode:
            params.approvalMode ??
            (previous ? recordedApprovalMode(previous.info) : DEFAULT_STANDALONE_APPROVAL_MODE),
        }
      : {}),
    accountMode: 'native',
    resultSchema: params.resultSchema ?? previous?.info.resultSchema,
    ...(effort ? { effort } : {}),
    ...(workerLaunch
      ? {
          workerManaged: true,
          workerLeaseId: workerLaunch.leaseId,
          workerModelQuestions: effectiveModelQuestions(workerLaunch.modelQuestions),
        }
      : guidance),
    state: 'starting',
    ...untilResumed(previous),
    ...(discoveredSkills.length
      ? { availableCommands: mergeAdvertisedCommands(discoveredSkills) }
      : {}),
    ...(instructions ? { instructions } : {}),
    capabilities: {
      ...transport.adapter.capabilities,
      resumeAcrossWorkspaces:
        transport.adapter.capabilities.resumeAcrossWorkspaces === true &&
        // A source policy pins exact paths in the launch digest. Relocation must
        // not silently rewrite its grants while resuming the saved conversation.
        !workerLaunch?.filesystemPolicy &&
        // A capsule covers one slot checkout.
        !workerLaunch?.blind &&
        !transport.adapter.workspaceResumeUnavailableReason?.(resolved.version),
    },
  };
}

export function buildRunnerEnvironment(
  resolvedExecutable: string,
  environment: NodeJS.ProcessEnv,
  transport: NativeRunnerTransport,
  hostProtection: Awaited<ReturnType<typeof resolveFilesystemProtection>>['hostProtection'],
  workerLaunch?: NativeWorkerLaunch,
  standaloneEnv?: Readonly<Record<string, string>>,
  profile?: NativeProfileInfo,
): NodeJS.ProcessEnv {
  // A private worker source policy identifies a farm-created review workspace.
  // Ordinary native conversations never write trust into the operator's configuration.
  const sessionEnvironment = nativeEnvironment(resolvedExecutable, {
    ...environment,
    ...(hostProtection
      ? {
          TMPDIR: hostProtection.temporaryDirectory,
          ...Object.fromEntries(
            (transport.reviewTemporaryDirectoryVariables ?? []).map((name) => [
              name,
              hostProtection.temporaryDirectory,
            ]),
          ),
        }
      : {}),
  });
  // A worker resolves Node like its launch probe: project-pinned tools ahead of the runner's own
  // directory, which may hold the Node the runner was installed with (F318).
  if (workerLaunch) return nativeWorkerProjectToolsFirst(sessionEnvironment);
  return applyStandaloneSessionEnv(sessionEnvironment, standaloneEnv, profile);
}

export function reserveSessionRecord(
  state: ManagerState,
  info: NativeSessionInfo,
  context: Record<string, string>,
  discoveredSkills: NativeSessionAdvertisedCommand[],
  previous?: SessionRecord,
): SessionRecord {
  const record: SessionRecord = {
    workerHistory: previous?.workerHistory ?? new NativeWorkerHistory(),
    conversations: previous?.conversations ?? new Map(),
    info,
    events: previous?.events ?? [],
    // The window continues the previous generation's sequences.
    ...(previous?.eventWindow ? { eventWindow: previous.eventWindow } : {}),
    // So do its totals: a saved summary stands for every generation in the journal.
    ...(previous?.analytics ? { analytics: previous.analytics } : {}),
    commands: previous?.commands ?? new NativeCommandReceipts(),
    pendingRequests: new Map(),
    context,
    ...(previous?.fileRestore ? { fileRestore: previous.fileRestore } : {}),
    discoveredSkills,
    sending: false,
  };
  if (previous) state.waitingSessions.delete(previous);
  state.sessions.set(info.id, record);
  for (const command of record.commands.values()) {
    if (!command.queued) continue;
    if (command.leaseId !== info.workerLeaseId) {
      command.queued = false;
      command.state = 'failed';
    } else command.generation = info.generation;
  }
  if (previous) {
    const saved = state.persisted.get(previous);
    if (saved) state.persisted.set(record, saved);
  }
  try {
    persistRecord(state, record);
  } catch (error) {
    record.reservationError = error as Error;
    info.state = 'failed';
    info.recovery = 'Initial session reservation could not be persisted; no runner was launched.';
    throw error;
  }
  return record;
}

export function resolveSessionName(
  state: ManagerState,
  ownerPrincipalId: string,
  requestedName: string | undefined,
  previous?: SessionRecord,
  workerLaunch?: NativeWorkerLaunch,
): string | undefined {
  if (requestedName !== undefined) {
    if (requestedName === '') return undefined;
    assertUniqueActiveName(state, ownerPrincipalId, requestedName, previous?.info.id);
    return requestedName;
  }
  if (
    !workerLaunch &&
    previous?.info.name &&
    !findActiveSessionByName(state, ownerPrincipalId, previous.info.name, previous.info.id)
  )
    return previous.info.name;
  return undefined;
}
