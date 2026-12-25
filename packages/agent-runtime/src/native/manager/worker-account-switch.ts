import {
  type NativeProfileInfo,
  nativeProfileScopeToPrivacyTier,
  type NativeSessionCreateParams,
  type NativeSessionInfo,
  privacyTierAllows,
} from '@farmslot/protocol';

import { findNativeProfile } from '../account-profiles.js';
import { claudeSeatDirectory } from '../account-quota.js';
import { bridgeClaudeTranscript } from '../claude-transcript-bridge.js';
import { bridgeCodexRollout } from '../codex-rollout-bridge.js';
import { nativeRunnerDefinitions } from '../registry.js';
import {
  nativeWorkerEnvironment,
  type NativeWorkerLaunch,
  nativeWorkerLaunchDigest,
  nativeWorkerLaunchMatchesDigest,
  type NativeWorkerResumeParams,
} from '../worker-launch.js';

import { attachSessionLiveUsage } from './conversation-view.js';
import { appendSessionEvent } from './events.js';
import type { ManagerState, SessionRecord } from './types.js';

type WorkerAccountSwitch = NonNullable<NativeWorkerResumeParams['accountSwitch']>;

function refuse(message: string): never {
  throw Object.assign(new Error(message), { code: 'INVALID_PARAMS' });
}

/** The launch with everything that selects an account removed. */
function accountNeutralDigest(runner: string, launch: NativeWorkerLaunch): string {
  // CODEX_HOME selects the Codex login; a profile sets it itself, so it is not in `unset`.
  const account = new Set([...nativeRunnerDefinitions[runner]!.account.unset, 'CODEX_HOME']);
  return nativeWorkerLaunchDigest({
    ...launch,
    accountLabel: undefined,
    environment: {
      set: Object.fromEntries(
        Object.entries(launch.environment.set).filter(([name]) => !account.has(name)),
      ),
      unset: launch.environment.unset.filter((name) => !account.has(name)),
    },
  });
}

/**
 * Admits a stopped worker's resume on another account. The saved launch digest proves the source,
 * and only the account may differ from it: an approved launch keeps its tier, tools and grants.
 */
export function assertWorkerAccountSwitch(
  previous: SessionRecord,
  params: NativeSessionCreateParams,
  accountSwitch: WorkerAccountSwitch,
  launch: NativeWorkerLaunch | undefined,
  profile: NativeProfileInfo | undefined,
): void {
  const recorded = previous.context.workerLaunchDigest;
  if (!launch || !recorded || launch.blind || launch.reviewerEnvironmentKeys)
    refuse('Only a producing worker can switch account profiles');
  if (!profile) refuse('A worker account switch requires a registered native profile');
  if (previous.info.profileId === profile.id)
    refuse('The worker already runs on this account profile');
  if (
    !nativeWorkerLaunchMatchesDigest(recorded, accountSwitch.from) ||
    accountNeutralDigest(params.runner, accountSwitch.from) !==
      accountNeutralDigest(params.runner, launch)
  )
    refuse('A worker account switch must preserve its recorded launch configuration');
  // The host's own record decides the source's scope; a login without a profile is personal.
  const source = previous.info.profileId ? findNativeProfile(previous.info.profileId) : undefined;
  // A profile removed and registered again under the same ID is another account.
  if (
    previous.info.profileId &&
    (source?.accountContextId !== previous.info.accountContextId ||
      source.directory !== previous.context.profileDirectory)
  )
    refuse('The account profile the worker ran on is no longer registered');
  if ((source?.scope ?? 'personal') !== accountSwitch.scope)
    refuse(`The worker's own account is not in scope "${accountSwitch.scope}"`);
  const scope = profile.scope ?? 'personal';
  if (scope !== accountSwitch.scope)
    refuse(`Profile scope "${scope}" differs from the worker's scope "${accountSwitch.scope}"`);
  if (!privacyTierAllows(accountSwitch.privacyTier, nativeProfileScopeToPrivacyTier(scope)))
    refuse(
      `Profile scope "${scope}" is not permitted for privacy tier "${accountSwitch.privacyTier}"`,
    );
}

/** Puts the saved conversation where the target account's runner reads it, or refuses the switch. */
export async function bridgeWorkerConversation(
  previous: SessionRecord | undefined,
  accountSwitch: WorkerAccountSwitch | undefined,
  profile: NativeProfileInfo | undefined,
): Promise<boolean> {
  if (!previous || !accountSwitch || !profile) return false;
  const { runner, cwd, nativeSessionId } = previous.info;
  // A profile worker's directory is in its journal; any other worker's is in its launch.
  const environment = nativeWorkerEnvironment(accountSwitch.from);
  const recorded = previous.context.profileDirectory;
  if (runner === 'claude') {
    const { bridged } = await bridgeClaudeTranscript({
      sourceConfigDir: recorded || claudeSeatDirectory(environment),
      targetConfigDir: profile.directory,
      cwd,
      nativeSessionId,
    });
    if (bridged) return true;
  } else if (runner === 'codex') {
    const { available, bridged } = await bridgeCodexRollout({
      sourceHome: recorded || nativeRunnerDefinitions.codex!.account.standardDirectory(environment),
      targetHome: profile.directory,
      threadId: nativeSessionId,
    });
    if (available) return bridged;
  } else refuse(`Runner ${runner} cannot move a saved conversation to another account`);
  throw new Error('Cannot switch accounts: the saved conversation was not found');
}

/** The journal's audit of the switch: which seats, why, and what was spent before it. No secrets. */
export function recordWorkerAccountSwitch(
  state: ManagerState,
  record: SessionRecord,
  previous: NativeSessionInfo | undefined,
  accountSwitch: WorkerAccountSwitch | undefined,
  bridgedTranscript: boolean,
): void {
  if (!previous || !accountSwitch) return;
  const usage = attachSessionLiveUsage(previous, record.analytics).liveUsage;
  appendSessionEvent(state, record, {
    type: 'account.switched',
    data: {
      runner: record.info.runner,
      trigger: 'quota-exhausted',
      fromProfileId: previous.profileId ?? null,
      fromAccountLabel: previous.profileId ? null : (accountSwitch.from.accountLabel ?? null),
      toProfileId: record.info.profileId ?? null,
      fromAccountContextId: previous.accountContextId,
      toAccountContextId: record.info.accountContextId,
      scope: accountSwitch.scope,
      privacyTier: accountSwitch.privacyTier,
      bridgedTranscript,
      costBeforeSwitch: usage?.available
        ? {
            usd: usage.costUsd,
            source: usage.costSource ?? null,
            inputTokens: usage.inputTokens ?? null,
            outputTokens: usage.outputTokens ?? null,
          }
        : null,
    },
  });
}
