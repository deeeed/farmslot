import {
  isNativeProfileScope,
  isPrivacyTier,
  type NativeProfileStatusResult,
  type NativeSessionInfo,
} from '@farmslot/protocol';
import { Methods } from '@farmslot/protocol/rpc';

import {
  addNativeProfile,
  inspectNativeProfile,
  listNativeProfiles,
  nativeProfileEnvironment,
  removeNativeProfile,
} from './account-profiles.js';
import type { NativeSessionClient } from './client.js';
import { withCwdGit } from './cwd-git.js';
import { nativeRunnerDefinitions } from './registry.js';
import { parseSessionModelTarget } from './session-model-target.js';

export const NATIVE_PROFILE_METHODS: readonly string[] = [
  Methods.NATIVE_PROFILE_LIST,
  Methods.NATIVE_PROFILE_ADD,
  Methods.NATIVE_PROFILE_STATUS,
  Methods.NATIVE_PROFILE_REMOVE,
];

/** Profile methods, and the settings a session changes between turns to resume on. */
export const isNativeProfileRoute = (method: string): boolean =>
  method === Methods.NATIVE_SESSION_SWITCH_PROFILE ||
  method === Methods.NATIVE_SESSION_SET_MODEL ||
  NATIVE_PROFILE_METHODS.includes(method);

function string(params: Record<string, unknown>, name: string): string {
  if (typeof params[name] !== 'string' || !params[name].trim())
    throw new Error(`${name} must be a nonempty string`);
  return params[name];
}
function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
function sessionStopped(session: NativeSessionInfo): boolean {
  return (
    ['closed', 'failed'].includes(session.state) &&
    (!session.processPid || session.processStopped === true)
  );
}

export interface NativeProfileRouteOptions {
  resolveExecutable?: (runner: string) => Promise<string | undefined> | string | undefined;
}

export function validateNativeProfileParams(params: Record<string, unknown>): void {
  if (
    Object.keys(params).some(
      (key) =>
        ![
          'executionNodeId',
          'profileId',
          'runner',
          'directory',
          'accountContextId',
          'scope',
          'failoverPriority',
          'authOverlay',
        ].includes(key),
    )
  )
    throw new Error(
      'Native profiles accept native directories, not credentials or environment overrides',
    );
}

/** Called only after execution-node ownership is authorized, using that node's environment. */
export async function routeNativeProfile(
  client: NativeSessionClient,
  owner: string,
  method: string,
  params: Record<string, unknown>,
  options?: NativeProfileRouteOptions,
): Promise<unknown> {
  if (method === Methods.NATIVE_SESSION_SWITCH_PROFILE) {
    const result = await routeNativeSwitchProfile(client, owner, params);
    const [session] = await withCwdGit([result.session]);
    return { session };
  }
  if (method === Methods.NATIVE_SESSION_SET_MODEL) {
    const target = parseSessionModelTarget(params);
    const [session] = await withCwdGit([
      await client.setModel(owner, string(params, 'sessionId'), target),
    ]);
    return { session };
  }
  validateNativeProfileParams(params);
  if (method === Methods.NATIVE_PROFILE_LIST) return { profiles: listNativeProfiles() };
  const id = string(params, 'profileId');
  if (method === Methods.NATIVE_PROFILE_ADD) {
    if (params.scope !== undefined && !isNativeProfileScope(params.scope))
      throw new Error('scope must be personal, work, or org');
    if (
      params.failoverPriority !== undefined &&
      (typeof params.failoverPriority !== 'number' ||
        !Number.isFinite(params.failoverPriority) ||
        !Number.isInteger(params.failoverPriority))
    )
      throw new Error('failoverPriority must be a finite integer');
    if (params.authOverlay !== undefined && params.authOverlay !== true)
      throw new Error('authOverlay must be true when set');
    return {
      profile: await addNativeProfile({
        profileId: id,
        runner: string(params, 'runner'),
        ...(params.directory !== undefined ? { directory: string(params, 'directory') } : {}),
        ...(params.scope !== undefined ? { scope: params.scope } : {}),
        ...(params.failoverPriority !== undefined
          ? { failoverPriority: params.failoverPriority }
          : {}),
        ...(params.authOverlay ? { authOverlay: true } : {}),
      }),
    };
  }
  if (method === Methods.NATIVE_PROFILE_STATUS)
    return inspectNativeProfile(id, async (profile): Promise<NativeProfileStatusResult> => {
      const definition = nativeRunnerDefinitions[profile.runner];
      const configuredExecutable = (await options?.resolveExecutable?.(profile.runner))?.trim();
      const executable = configuredExecutable || definition.binary;
      const account = await definition.account.observe({
        cwd: profile.directory,
        executable,
        env: nativeProfileEnvironment(profile),
      });
      const loginCommand = [
        'env',
        ...definition.account.unset.flatMap((name) => ['-u', name]),
        ...Object.entries(definition.account.environment(profile.directory)).map(
          ([key, value]) => `${key}=${value}`,
        ),
        account.executable ?? executable,
        ...definition.account.loginArgs,
      ]
        .map(quote)
        .join(' ');
      return { profile, account, loginCommand };
    });
  if (method === Methods.NATIVE_PROFILE_REMOVE) {
    await removeNativeProfile(id, string(params, 'accountContextId'), async (profile) => {
      const sessions = (await client.list(owner)).filter(
        (session) => session.profileId === profile.id,
      );
      if (sessions.some((session) => session.workerManaged && !sessionStopped(session)))
        throw new Error('Stop this profile’s worker runs before removing the profile');
      for (const session of sessions) {
        // Retirement blocks new launches. A stopped worker needs no standalone
        // close request, which correctly requires its separate task controls.
        if (session.workerManaged) continue;
        await client.close(owner, session.id);
        const stopped = (await client.read(owner, session.id, undefined, 1)).session;
        if (!sessionStopped(stopped))
          throw new Error('Native profile process cleanup is not confirmed');
      }
    });
    return { removed: true };
  }
  throw new Error('Unknown native profile method');
}

export async function routeNativeSwitchProfile(
  client: NativeSessionClient,
  owner: string,
  params: Record<string, unknown>,
): Promise<{ session: NativeSessionInfo }> {
  const sessionId = string(params, 'sessionId');
  let profileId: string | null | undefined;
  if (params.profileId === null || params.profileId === undefined) {
    profileId = params.profileId;
  } else if (typeof params.profileId === 'string' && params.profileId.trim()) {
    profileId = params.profileId.trim();
  } else {
    throw Object.assign(new Error('profileId must be a nonempty string or null'), {
      code: 'INVALID_PARAMS',
    });
  }
  const accountContextId =
    params.accountContextId !== undefined ? string(params, 'accountContextId') : undefined;
  if (profileId && !accountContextId) {
    throw Object.assign(
      new Error('accountContextId is required when switching to a named profile'),
      { code: 'INVALID_PARAMS' },
    );
  }
  if (params.privacyTier !== undefined && !isPrivacyTier(params.privacyTier)) {
    throw Object.assign(new Error('Unknown privacy tier'), { code: 'INVALID_PARAMS' });
  }
  const session = await client.switchProfile(owner, sessionId, {
    ...(profileId !== undefined ? { profileId } : {}),
    ...(accountContextId !== undefined ? { accountContextId } : {}),
    ...(params.privacyTier !== undefined ? { privacyTier: params.privacyTier } : {}),
  });
  return { session };
}
