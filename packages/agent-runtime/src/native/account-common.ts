import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';

import type {
  NativeAccountObservation,
  NativeAccountProbeOptions,
  NativeAccountState,
} from './account-types.js';
import { type AcpAuthMethod, AcpRpc, selectAcpAuthMethod } from './acp-rpc.js';
import { resolveRunnerLaunchCommand, versionProbeOptions } from './node-entrypoint.js';

const secretEnv = createRequire(import.meta.url)('../../scripts/secret-env.cjs') as {
  stripSecrets(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
};

/** A copy of `env` without the gateway, node and farm secrets no runner process receives. */
export function withoutSecrets(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return secretEnv.stripSecrets({ ...env });
}

export class AccountProbeError extends Error {
  constructor(
    readonly reason: NonNullable<NativeAccountObservation['reason']>,
    /** The command's own exit status, when it exited rather than being killed or not starting. */
    readonly exitCode?: number,
  ) {
    super(reason);
  }
}
export function accountObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new AccountProbeError('malformed-status');
  return value as Record<string, unknown>;
}
/** Bound native public fields; unsupported values are unavailable rather than coerced. */
export function accountString(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.trim() &&
    value.length <= 320 &&
    !/[\u0000-\u001f\u007f]/u.test(value)
    ? value.trim()
    : undefined;
}
export function accountId(value: unknown): string | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? String(value)
    : accountString(value);
}
export const unavailableAccount = (): NativeAccountState => ({
  login: 'unavailable',
  mode: 'unknown',
  identityQuality: 'unavailable',
});
export const signedOutAccount = (): NativeAccountState => ({
  login: 'signed-out',
  mode: 'unknown',
  identityQuality: 'unavailable',
});

/** Some native status commands return exit1 with a valid signed-out JSON response. */
export function accountCommand(
  executable: string,
  args: string[],
  { timeoutMs = 15_000, ...options }: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
  allowStatusExit = false,
): Promise<string> {
  const launch = resolveRunnerLaunchCommand(executable, args);
  return new Promise((resolveOutput, reject) => {
    execFile(
      launch.command,
      launch.args,
      {
        ...options,
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        killSignal: 'SIGKILL',
      },
      (error, stdout) => {
        if (error && !(allowStatusExit && error.code === 1 && !error.killed && !error.signal)) {
          const exited = typeof error.code === 'number' && !error.killed && !error.signal;
          reject(
            new AccountProbeError('status-unavailable', exited ? Number(error.code) : undefined),
          );
          return;
        }
        resolveOutput(stdout);
      },
    );
  });
}
export async function accountJsonCommand(
  executable: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<unknown> {
  const text = await accountCommand(executable, args, options, true);
  try {
    return JSON.parse(text);
  } catch {
    throw new AccountProbeError('malformed-status');
  }
}

export async function resolveNativeAccountExecutable(
  binary: string,
  options: NativeAccountProbeOptions,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const requested = binary.startsWith('~/') ? join(env.HOME ?? homedir(), binary.slice(2)) : binary;
  const candidates = isAbsolute(requested)
    ? [requested]
    : requested.includes('/')
      ? [resolve(options.cwd, requested)]
      : (env.PATH ?? '').split(delimiter).map((dir) => resolve(options.cwd, dir, requested));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
    } catch (error) {
      if (['ENOENT', 'EACCES', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
        continue;
      throw new AccountProbeError('executable-unavailable');
    }
    // Keep configured shims/wrappers intact: the explicit environment selects their profile/version.
    try {
      return await realpath(candidate);
    } catch {
      throw new AccountProbeError('executable-unavailable');
    }
  }
}

export async function observeNativeAccount(
  runner: NativeAccountObservation['runner'],
  binary: string,
  options: NativeAccountProbeOptions,
  probe: (options: {
    cwd: string;
    executable: string;
    env: NodeJS.ProcessEnv;
  }) => Promise<NativeAccountState>,
): Promise<NativeAccountObservation> {
  const base: NativeAccountObservation = {
    runner,
    installed: false,
    ...unavailableAccount(),
    observedAt: new Date().toISOString(),
  };
  const env = withoutSecrets(options.env ?? process.env);
  try {
    const executable = await resolveNativeAccountExecutable(
      options.executable ?? binary,
      options,
      env,
    );
    if (!executable) return { ...base, reason: 'not-installed' };
    base.installed = true;
    base.executable = executable;
    env.PATH = `${dirname(executable)}${delimiter}${env.PATH ?? ''}`;
    const context = { cwd: options.cwd, executable, env };
    const versionContext = versionProbeOptions(env, options.cwd);
    let version;
    try {
      version = accountString(
        (await accountCommand(executable, ['--version'], versionContext)).trim(),
      );
    } catch {
      throw new AccountProbeError('version-unavailable');
    }
    if (!version) throw new AccountProbeError('version-unavailable');
    base.version = version;
    return { ...base, ...(await probe(context)), observedAt: new Date().toISOString() };
  } catch (error) {
    return {
      ...base,
      ...unavailableAccount(),
      reason: error instanceof AccountProbeError ? error.reason : 'status-unavailable',
      observedAt: new Date().toISOString(),
    };
  }
}

/** Cleanup failure overrides a status result, so a leaked probe never appears ready. */
export async function accountProtocolProbe<T = NativeAccountState>(
  process: { close(): Promise<void> },
  probe: () => Promise<T>,
  stopped: () => boolean,
): Promise<T> {
  let result: T | undefined;
  let failure: unknown;
  try {
    result = await probe();
  } catch (error) {
    failure = error;
  }
  try {
    await process.close();
  } catch {
    throw new AccountProbeError('cleanup-unconfirmed');
  }
  if (!stopped()) throw new AccountProbeError('cleanup-unconfirmed');
  if (failure) throw failure;
  if (!result) throw new AccountProbeError('status-unavailable');
  return result;
}

/**
 * An ACP runner's login from a headless `authenticate`, without opening a session. Grok and
 * OpenCode supply their arguments, login method and how the result reads.
 */
export function observeAcpAccount(
  runner: NativeAccountObservation['runner'],
  binary: string,
  options: NativeAccountProbeOptions,
  probe: {
    args: string[];
    env?: Record<string, string>;
    authMethod: AcpAuthMethod;
    state(result: unknown): NativeAccountState;
  },
): Promise<NativeAccountObservation> {
  return observeNativeAccount(runner, binary, options, async (context) => {
    let exited = false;
    let cleanupConfirmed = false;
    const child = new AcpRpc(
      { ...context, env: { ...context.env, ...probe.env } },
      probe.args,
      (message) => {
        if (message.id !== undefined && message.method)
          child.write({
            id: message.id,
            error: {
              code: -32601,
              message: 'Account observation does not implement client operations',
            },
          });
      },
      (_error, stopped) => {
        exited = true;
        cleanupConfirmed = stopped;
      },
    );
    return accountProtocolProbe(
      child,
      async () => {
        const init = accountObject(
          await child.request('initialize', {
            protocolVersion: 1,
            clientCapabilities: {},
            clientInfo: { name: 'farmslot-account-status', version: '1' },
          }),
        );
        if (init.protocolVersion !== 1) throw new AccountProbeError('malformed-status');
        let methodId: string | undefined;
        try {
          methodId = selectAcpAuthMethod(init.authMethods, probe.authMethod);
        } catch {
          throw new AccountProbeError('malformed-status');
        }
        if (!methodId) return { ...unavailableAccount(), reason: 'native-auth-unavailable' };
        // Never select an interactive login or an API-key fallback during observation.
        return probe.state(
          await child.request('authenticate', { methodId, _meta: { headless: true } }),
        );
      },
      () => exited && cleanupConfirmed,
    );
  });
}
