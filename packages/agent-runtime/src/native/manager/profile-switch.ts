import path from 'node:path';

import {
  type NativeProfileInfo,
  nativeProfilePrivacyBlocker,
  type NativeSessionInfo,
  type PrivacyTier,
} from '@farmslot/protocol';

import { requireNativeProfile } from '../account-profiles.js';
import { claudeSeatDirectory } from '../account-quota.js';
import { bridgeClaudeTranscript } from '../claude-transcript-bridge.js';
import type { SessionModelTarget } from '../session-model-target.js';

import { assertAdmissionOpen } from './admission.js';
import { closeSession } from './close.js';
import { snapshotSession } from './conversation-view.js';
import { executionContext } from './environment.js';
import { appendSessionEvent } from './events.js';
import { persistRecord } from './journal.js';
import { hydrateRecord } from './journal-replay.js';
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

const SWITCHING_PROFILES = 'switching account profiles';
const CHANGING_MODEL = 'changing the model';

function assertBetweenTurns(record: SessionRecord, change: string): void {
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
    throw Object.assign(new Error(`Wait for the current turn to finish before ${change}`), {
      code: 'NATIVE_SESSION_BUSY',
    });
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
  const blocker = nativeProfilePrivacyBlocker(privacyTier, profile);
  if (blocker) throw Object.assign(new Error(blocker), { code: 'INVALID_PARAMS' });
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
  change: string,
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
    throw Object.assign(new Error(`Session state changed while ${change}; retry between turns`), {
      code: 'NATIVE_SESSION_BUSY',
    });
  }
}

/**
 * The caller's standalone session, replayed and held: a write to an evicted session replays it first,
 * which would drop a setting changed before that.
 */
function settingRecord(state: ManagerState, owner: string, id: string): SessionRecord {
  const record = ownedRecord(state, owner, id);
  assertUnmanagedSession(state, owner, id);
  return hydrateRecord(state, record);
}

/** Stops the runner cleanly. The conversation resumes from its saved session with the next start. */
async function stopRunner(state: ManagerState, owner: string, record: SessionRecord, what: string) {
  if (!isEndedState(record.info.state)) await closeSession(state, owner, record.info.id);
  if (record.info.processPid && !record.info.processStopped)
    throw new Error(`Native process cleanup is unconfirmed; ${what} is blocked`);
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
  const record = settingRecord(state, owner, id);
  assertBetweenTurns(record, SWITCHING_PROFILES);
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
    await stopRunner(state, owner, record, 'profile switch');

    const { bridgedTranscript, subagentsCopied } = await bridgeClaudeTranscriptIfNeeded(
      record,
      profile,
    );
    assertSwitchTargetUnchanged(
      state,
      id,
      record,
      startGeneration,
      knownSessionIds,
      SWITCHING_PROFILES,
    );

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

/** Resuming needs a saved conversation, which a session has once its first message was sent. */
function assertModelChangeResumes(record: SessionRecord): void {
  // What the runner's version can do, not only what its adapter offers.
  const { resume, resumeUnavailableReason } = snapshotSession(record).capabilities;
  const refusal = record.context.sessionEnvDigest
    ? 'Cannot change the model of a session with custom environment overrides'
    : !resume
      ? (resumeUnavailableReason ??
        'This runner cannot resume a conversation, so its model is fixed')
      : record.info.nativeSessionHasInput !== true &&
          !record.commands.size &&
          !record.events.some((event) => event.type === 'turn.started')
        ? 'Send a first message before changing the model'
        : undefined;
  if (refusal) throw Object.assign(new Error(refusal), { code: 'INVALID_PARAMS' });
}

/**
 * Change a standalone session's model or effort strictly between turns, the way
 * `switchSessionProfile` changes its account: the runner stops cleanly and the saved conversation
 * resumes on the new setting. The `model.switched` journal event names only models and efforts.
 */
export async function setSessionModel(
  state: ManagerState,
  owner: string,
  id: string,
  target: SessionModelTarget,
): Promise<NativeSessionInfo> {
  assertAdmissionOpen(state);
  const record = settingRecord(state, owner, id);
  assertBetweenTurns(record, CHANGING_MODEL);
  const { model: fromModel, effort: fromEffort } = record.info;
  const model = target.model === undefined ? fromModel : (target.model ?? undefined);
  const effort = target.effort === undefined ? fromEffort : (target.effort ?? undefined);
  if (model === fromModel && effort === fromEffort) return snapshotSession(record);
  assertModelChangeResumes(record);

  const startGeneration = record.info.generation;
  const knownSessionIds = new Set(state.sessions.keys());
  record.configuring = true;
  try {
    await stopRunner(state, owner, record, 'model change');
    assertSwitchTargetUnchanged(
      state,
      id,
      record,
      startGeneration,
      knownSessionIds,
      CHANGING_MODEL,
    );
    if (model) record.info.model = model;
    else delete record.info.model;
    if (effort) record.info.effort = effort;
    else delete record.info.effort;
    // What the stopped runner reported; the next start reports its own.
    if (model !== fromModel) delete record.info.observedModel;
    // One journal entry holds the new setting and its event, so neither is kept without the other.
    appendSessionEvent(state, record, {
      type: 'model.switched',
      data: {
        runner: record.info.runner,
        fromModel: fromModel ?? null,
        toModel: model ?? null,
        fromEffort: fromEffort ?? null,
        toEffort: effort ?? null,
      },
    });
    return snapshotSession(record);
  } finally {
    record.configuring = false;
  }
}
