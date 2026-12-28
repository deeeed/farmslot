import { existsSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  accountJsonCommand,
  accountObject,
  AccountProbeError,
  accountProtocolProbe,
  observeNativeAccount,
  resolveNativeAccountExecutable,
  signedOutAccount,
} from './account-common.js';
import { antigravityUsageWindows } from './account-quota.js';
import type { NativeAccountProbeOptions, NativeAccountState } from './account-types.js';
import { createAcpAdapter } from './acp.js';
import {
  acpConfigChoices,
  type AcpObject,
  acpObject,
  type AcpRequest,
  AcpRpc,
  AcpRpcError,
  setAcpConfigOption,
} from './acp-rpc.js';
import { ACP_AUTH_REQUIRED_CODE } from './auth-error.js';
import { runsToolsUnasked, sandboxReplacesApprovals } from './review-sandbox.js';

export function antigravityBinary(environment: NodeJS.ProcessEnv = process.env): string {
  return environment.FARMSLOT_AGY_EXECUTABLE || 'agy';
}

export function antigravityProfileEnvironment(
  directory: string,
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const defaultHome = base.HOME || homedir();
  const canonicalDefault = existsSync(defaultHome)
    ? realpathSync(defaultHome)
    : resolve(defaultHome);
  if (directory === canonicalDefault) return {};
  return {
    HOME: directory,
    GIT_CONFIG_GLOBAL: base.GIT_CONFIG_GLOBAL ?? join(defaultHome, '.gitconfig'),
  };
}

function advertisedAntigravityModelIds(session: AcpObject): string[] {
  const models =
    session.models && typeof session.models === 'object' && !Array.isArray(session.models)
      ? (session.models as AcpObject)
      : undefined;
  const available = Array.isArray(models?.availableModels) ? models.availableModels : [];
  const ids: string[] = [];
  for (const entry of available) {
    const model = acpObject(entry);
    if (typeof model.modelId === 'string' && model.modelId.trim()) {
      ids.push(model.modelId);
    }
  }
  return ids;
}

/**
 * Antigravity advertises concrete model+thinking IDs in `session.models.availableModels`
 * (matching `agy models`) and model families + `thought_level` in `configOptions`.
 * Setting `configId: "model"` with a concrete ID selects both family and thinking level
 * and confirms both in the returned `configOptions`. Never silently falls back to default.
 */
export async function configureAntigravityModel(
  sessionId: string,
  session: AcpObject,
  requested: string,
  request: AcpRequest,
): Promise<string> {
  const availableModelIds = advertisedAntigravityModelIds(session);
  const familyIds = acpConfigChoices(session, 'model') ?? [];
  if (!availableModelIds.length && !familyIds.length) {
    throw new Error('Antigravity did not advertise available models for this account');
  }
  if (!availableModelIds.includes(requested) && !familyIds.includes(requested)) {
    throw new Error(
      `Antigravity model ${JSON.stringify(requested)} is not available for the selected account`,
    );
  }
  const configOptions = await setAcpConfigOption(
    request,
    sessionId,
    'model',
    requested,
    'Antigravity',
  );
  const modelOption = configOptions.find((entry) => entry.id === 'model');
  const thoughtOption = configOptions.find((entry) => entry.id === 'thought_level');
  const confirmedModel =
    typeof modelOption?.currentValue === 'string' ? modelOption.currentValue : undefined;
  const confirmedThought =
    typeof thoughtOption?.currentValue === 'string' ? thoughtOption.currentValue : undefined;
  const exactFamilyMatch = confirmedModel === requested;
  const combinedMatch =
    confirmedModel !== undefined &&
    confirmedThought !== undefined &&
    `${confirmedModel}-${confirmedThought}` === requested;
  if (!exactFamilyMatch && !combinedMatch) {
    throw new Error(
      `Antigravity did not confirm model ${JSON.stringify(requested)} (reported model=${JSON.stringify(confirmedModel ?? null)}, thought_level=${JSON.stringify(confirmedThought ?? null)})`,
    );
  }
  return requested;
}

export const antigravityNativeAdapter = createAcpAdapter({
  configureModel: configureAntigravityModel,
  defaultModeId: 'default',
  modes: ['default', 'plan'],
  startsOwnTurns: true,
  promptSteer: true,
  // The operator's Google login is in the macOS keychain, which a blind capsule denies.
  sandboxedAuthMethod: 'gemini-api-key',
  args(options) {
    if (options.effort && options.effort !== 'auto') {
      throw new Error('Antigravity effort must be selected through the model ID');
    }
    const addDirs = options.filesystemPolicy
      ? options.filesystemPolicy.writableRoots.flatMap((root) => ['--add-dir', root])
      : [];
    const autonomousWorker = options.approvalMode === undefined && runsToolsUnasked(options);
    const useSandbox =
      Boolean(options.filesystemPolicy) ||
      (autonomousWorker &&
        (sandboxReplacesApprovals(options.processSandbox) || options.safetyTier === 'full-auto'));
    return [
      'acp',
      // Isolate approval-gated ACP sessions from personal CLI settings.json (for example
      // toolPermission: "always-proceed") so Farmslot's ask/bypass approval gate stays
      // authoritative while sharing account auth and conversation history under app_data_dir.
      ...(!autonomousWorker ? ['--cli_dir_name', 'farmslot-acp'] : []),
      // A blind capsule denies ~/.gemini, which holds the operator's conversations.
      ...(options.processSandbox?.runnerHome
        ? ['--gemini_dir', join(options.processSandbox.runnerHome, 'gemini')]
        : []),
      ...addDirs,
      ...(useSandbox ? ['--sandbox'] : []),
      ...(autonomousWorker ? ['--dangerously-skip-permissions'] : []),
    ];
  },
});

/** The agy installer's default location, often missing from launchd and node-service PATHs. */
const ANTIGRAVITY_USER_INSTALL = '~/.local/bin/agy';

/** `agy` on PATH, else `~/.local/bin/agy`; explicit executables and overrides pass through. */
async function antigravityAccountBinary(options: NativeAccountProbeOptions): Promise<string> {
  const env = options.env ?? process.env;
  const binary = antigravityBinary(env);
  if (options.executable || binary !== 'agy') return binary;
  try {
    return (await resolveNativeAccountExecutable(binary, options, env))
      ? binary
      : ANTIGRAVITY_USER_INSTALL;
  } catch {
    // An unreadable PATH entry: observeNativeAccount resolves `agy` again and reports why.
    return binary;
  }
}

/** Inside the node's 15s observation deadline, so a slow read never costs the login result. */
const ANTIGRAVITY_USAGE_TIMEOUT_MS = 8_000;
/** agy's exit status for an unknown command or flag; a failed `usage` read exits 1. */
const AGY_USAGE_ERROR_EXIT = 2;

type AntigravityQuota = Pick<NativeAccountState, 'quota' | 'quotaError'>;

/** Gemini + Claude/GPT pool windows from `agy usage --json`, or why there are none. */
async function antigravityUsageQuota(context: {
  cwd: string;
  executable: string;
  env: NodeJS.ProcessEnv;
}): Promise<AntigravityQuota> {
  let output: unknown;
  try {
    output = await accountJsonCommand(context.executable, ['usage', '--json'], {
      ...context,
      timeoutMs: ANTIGRAVITY_USAGE_TIMEOUT_MS,
    });
  } catch (error) {
    // Quota is advisory and the login result still stands. agy builds before `usage` reject the
    // command; any other failure keeps the last sample (stale).
    const unsupported =
      error instanceof AccountProbeError && error.exitCode === AGY_USAGE_ERROR_EXIT;
    console.warn(`[native-account] antigravity usage ${unsupported ? 'unsupported' : 'failed'}`);
    return { quotaError: unsupported ? 'unsupported' : 'read-failed' };
  }
  const windows = antigravityUsageWindows(output);
  return windows.length
    ? { quota: { windows, source: 'native-rpc', observedAt: new Date().toISOString() } }
    : { quotaError: 'read-failed' };
}

/**
 * The account email `agy` stores next to its login, the only field read from that file. Hosts that
 * keep the login in the system keychain have no such file, and their account stays unidentified.
 * Neither the file's contents nor a parse error (which quotes them) leaves this function.
 */
async function antigravityLoginEmail(env: NodeJS.ProcessEnv): Promise<string | null> {
  const file = join(env.HOME || homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  let email: unknown;
  try {
    ({ id_token_email: email } = accountObject(JSON.parse(await readFile(file, 'utf8'))));
  } catch {
    // Missing, unreadable or half-written: the login result stands without a name.
    return null;
  }
  if (typeof email !== 'string') return null;
  const trimmed = email.trim();
  return /^[^\s@]{1,128}@[^\s@]{1,125}$/.test(trimmed) ? trimmed : null;
}

/**
 * Structured Antigravity account check over ACP `initialize` + read-only `session/list`.
 * Never opens a new conversation or parses CLI text. With `quota`, `agy usage --json` runs
 * alongside and its windows attach to an authenticated observation.
 */
export async function observeAntigravityAccount(options: NativeAccountProbeOptions) {
  return observeNativeAccount(
    'antigravity',
    await antigravityAccountBinary(options),
    options,
    async (context) => {
      // Read around the probe: a login that changed meanwhile leaves its quota without an owner.
      const emailBefore = await antigravityLoginEmail(context.env);
      const quota = options.quota ? antigravityUsageQuota(context) : undefined;
      let exited = false;
      let cleanupConfirmed = false;
      const child = new AcpRpc(
        context,
        ['acp'],
        (message) => {
          if (message.id !== undefined && message.method) {
            child.write({
              id: message.id,
              error: {
                code: -32601,
                message: 'Account observation does not implement client operations',
              },
            });
          }
        },
        (_error, stopped) => {
          exited = true;
          cleanupConfirmed = stopped;
        },
      );
      const state = await accountProtocolProbe<NativeAccountState>(
        child,
        async () => {
          try {
            const init = accountObject(
              await child.request('initialize', {
                protocolVersion: 1,
                clientCapabilities: {},
                clientInfo: { name: 'farmslot-account-status', version: '1' },
              }),
            );
            if (init.protocolVersion !== 1) throw new AccountProbeError('malformed-status');
            const listed = accountObject(await child.request('session/list', { cwd: context.cwd }));
            if (!Array.isArray(listed.sessions)) throw new AccountProbeError('malformed-status');
            return {
              login: 'authenticated',
              mode: 'unknown',
              identityQuality: 'unavailable',
            };
          } catch (error) {
            if (error instanceof AcpRpcError && error.code === ACP_AUTH_REQUIRED_CODE) {
              return signedOutAccount();
            }
            if (error instanceof AccountProbeError) throw error;
            throw new AccountProbeError('status-unavailable');
          }
        },
        () => exited && cleanupConfirmed,
      );
      const usage = await quota;
      if (state.login !== 'authenticated') return state;
      const email = emailBefore && (await antigravityLoginEmail(context.env));
      const identified: NativeAccountState =
        email && email === emailBefore
          ? { ...state, identity: { email }, identityQuality: 'display-only' }
          : state;
      return usage ? { ...identified, ...usage } : identified;
    },
  );
}
