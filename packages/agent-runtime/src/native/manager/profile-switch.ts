import path from 'node:path';

import {
  type NativeProfileInfo,
  nativeProfileScopeToPrivacyTier,
  type NativeSessionInfo,
  type PrivacyTier,
  privacyTierAllows,
} from '@farmslot/protocol';

import { requireNativeProfile } from '../account-profiles.js';
import { claudeSeatDirectory } from '../account-quota.js';
import { bridgeClaudeTranscript } from '../claude-transcript-bridge.js';

import { assertAdmissionOpen } from './admission.js';
import { closeSession } from './close.js';
import { snapshotSession } from './conversation-view.js';
import { executionContext } from './environment.js';
import { appendSessionEvent } from './events.js';
import { persistRecord } from './journal.js';
import { ownedRecord } from './process-liveness.js';
import { isEndedState, type ManagerState, type SessionRecord } from './types.js';
import { assertUnmanagedSession } from './worker-lifecycle.js';

export interface SwitchSessionProfileTarget {
  profileId?: string | null;
  accountContextId?: string;
  privacyTier?: PrivacyTier;
}

function ambientAccountContextId(
  state: Pick<ManagerState, 'executionNodeId'>,
  ownerPrincipalId: string,
): string {
  return state.executionNodeId === 'local'
    ? `native-local:${ownerPrincipalId}`
    : `native-node:${JSON.stringify([state.executionNodeId, ownerPrincipalId])}`;
}

function assertBetweenTurns(record: SessionRecord): void {
  const allowedState =
    record.info.state === 'idle' ||
    record.info.state === 'failed' ||
    record.info.state === 'closed';
  const hasLivePendingCommand =
    record.info.state === 'idle' &&
    [...record.commands.values()].some(
      (command) =>
        command.generation === record.info.generation &&
        (command.queued === true || ['pending', 'unknown', 'accepted'].includes(command.state)),
    );
  if (
    !allowedState ||
    record.sending ||
    record.configuring ||
    record.compacting ||
    record.pendingRequests.size > 0 ||
    Boolean(record.turnEnd) ||
    hasLivePendingCommand
  ) {
    throw Object.assign(
      new Error('Wait for the current turn to finish before switching account profiles'),
      { code: 'NATIVE_SESSION_BUSY' },
    );
  }
}

function resolveTargetProfile(
  runner: string,
  target: SwitchSessionProfileTarget,
): NativeProfileInfo | undefined {
  const rawId = typeof target.profileId === 'string' ? target.profileId.trim() : '';
  if (!rawId) return undefined;
  const profile = requireNativeProfile(rawId, runner);
  if (target.accountContextId !== profile.accountContextId) {
    throw Object.assign(
      new Error('Native account profile changed; select its current account binding'),
      { code: 'INVALID_PARAMS' },
    );
  }
  return profile;
}

function assertPrivacyAndScopeAllowed(
  privacyTier: PrivacyTier | undefined,
  profile: NativeProfileInfo | undefined,
): void {
  if (privacyTier === undefined) return;
  const targetTier = nativeProfileScopeToPrivacyTier(profile?.scope);
  if (!privacyTierAllows(privacyTier, targetTier)) {
    throw Object.assign(
      new Error(
        `Profile scope "${profile?.scope ?? 'personal'}" is not permitted for privacy tier "${privacyTier}"`,
      ),
      { code: 'INVALID_PARAMS' },
    );
  }
}

async function bridgeClaudeTranscriptIfNeeded(
  record: SessionRecord,
  profile: NativeProfileInfo | undefined,
): Promise<{ bridgedTranscript: boolean; subagentsCopied: number }> {
  if (record.info.runner !== 'claude' || !record.info.nativeSessionId) {
    return { bridgedTranscript: false, subagentsCopied: 0 };
  }
  const sourceConfigDir = record.context.claudeConfigDir || claudeSeatDirectory(process.env);
  const targetConfigDir = profile ? profile.directory : claudeSeatDirectory(process.env);
  const result = await bridgeClaudeTranscript({
    sourceConfigDir,
    targetConfigDir,
    cwd: record.info.cwd,
    nativeSessionId: record.info.nativeSessionId,
  });
  const sameConfigDir = path.resolve(sourceConfigDir) === path.resolve(targetConfigDir);
  const hasPriorInput =
    record.info.nativeSessionHasInput !== false ||
    record.events.some(
      (event) => event.type === 'turn.started' || event.type === 'command.submitted',
    );
  if (hasPriorInput && !sameConfigDir && !result.bridged) {
    throw new Error(
      'Cannot switch Claude profile: source session transcript was not found for bridging',
    );
  }
  return { bridgedTranscript: result.bridged, subagentsCopied: result.subagentsCopied };
}

function assertSwitchTargetUnchanged(
  state: ManagerState,
  id: string,
  record: SessionRecord,
  startGeneration: string,
  knownSessionIds: ReadonlySet<string>,
): void {
  const supersededByResume =
    Boolean(record.info.nativeSessionId) &&
    [...state.sessions.values()].some(
      (candidate) =>
        candidate !== record &&
        !knownSessionIds.has(candidate.info.id) &&
        candidate.info.runner === record.info.runner &&
        candidate.info.nativeSessionId === record.info.nativeSessionId,
    );
  if (
    state.sessions.get(id) !== record ||
    record.info.generation !== startGeneration ||
    !isEndedState(record.info.state) ||
    supersededByResume
  ) {
    throw Object.assign(
      new Error('Session state changed while switching account profiles; retry between turns'),
      { code: 'NATIVE_SESSION_BUSY' },
    );
  }
}

/**
 * Switch a standalone native session to another account profile (or back to the node default)
 * strictly between turns. Closes the active child process cleanly, atomically bridges Claude's
 * JSONL transcript when required, persists the updated execution context, and emits an
 * `account.switched` journal event with zero secrets.
 */
export async function switchSessionProfile(
  state: ManagerState,
  owner: string,
  id: string,
  target: SwitchSessionProfileTarget,
): Promise<NativeSessionInfo> {
  assertAdmissionOpen(state);
  const record = ownedRecord(state, owner, id);
  assertUnmanagedSession(state, owner, id);
  assertBetweenTurns(record);
  if (record.context.sessionEnvDigest) {
    throw Object.assign(
      new Error('Cannot switch account profiles on a session with custom environment overrides'),
      { code: 'INVALID_PARAMS' },
    );
  }

  const profile = resolveTargetProfile(record.info.runner, target);
  assertPrivacyAndScopeAllowed(target.privacyTier, profile);

  const nextAccountContextId = profile
    ? profile.accountContextId
    : ambientAccountContextId(state, owner);
  if (
    record.info.profileId === profile?.id &&
    record.info.accountContextId === nextAccountContextId
  ) {
    return snapshotSession(record);
  }

  const startGeneration = record.info.generation;
  const knownSessionIds = new Set(state.sessions.keys());
  record.configuring = true;
  try {
    if (!isEndedState(record.info.state)) {
      await closeSession(state, owner, id);
    }
    if (record.info.processPid && !record.info.processStopped) {
      throw new Error('Native process cleanup is unconfirmed; profile switch is blocked');
    }

    const { bridgedTranscript, subagentsCopied } = await bridgeClaudeTranscriptIfNeeded(
      record,
      profile,
    );
    assertSwitchTargetUnchanged(state, id, record, startGeneration, knownSessionIds);

    const fromProfileId = record.info.profileId ?? null;
    const fromAccountContextId = record.info.accountContextId;
    const nextContext = executionContext(
      undefined,
      record.info.runner,
      profile,
      undefined,
      record.context,
    );
    nextContext.accountSwitchPending = '1';

    record.context = nextContext;
    if (profile) record.info.profileId = profile.id;
    else delete record.info.profileId;
    record.info.accountContextId = nextAccountContextId;
    persistRecord(state, record);
    appendSessionEvent(state, record, {
      type: 'account.switched',
      data: {
        runner: record.info.runner,
        fromProfileId,
        toProfileId: profile?.id ?? null,
        fromAccountContextId,
        toAccountContextId: nextAccountContextId,
        bridgedTranscript,
        ...(subagentsCopied > 0 ? { subagentsCopied } : {}),
      },
    });
    return snapshotSession(record);
  } finally {
    record.configuring = false;
  }
}
