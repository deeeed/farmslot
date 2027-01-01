import type { NativeAccountProbeOptions } from '@farmslot/agent-runtime/native/account-types';
import {
  detectNativeAuthFailureDetail,
  formatRunnerAuthMessage,
  formatRunnerAuthUserAction,
  formatRunnerLoginCommand,
  RUNNER_AUTH_REQUIRED_CODE,
} from '@farmslot/agent-runtime/native/auth-error';
import {
  nativeRunnerDefinitions,
  nativeRunnerLoginSpec,
} from '@farmslot/agent-runtime/native/registry';
import type { NativeAccountObservation } from '@farmslot/protocol';

import { GatewayMethodError } from '../../core/method-error.js';
import { getNode } from '../../fleet/machine-registry.js';
import { normalizeRunner } from '../registry.js';
import { observeRemoteRunnerAccount } from '../remote-runner-account.js';

export interface RunnerAuthRequiredDetails {
  runner: string;
  node: string;
  loginCommand: string;
  profileId?: string;
  accountLabel?: string;
  detail?: string;
}

export interface CreateRunnerAuthRequiredErrorInput {
  runner: string;
  node: string;
  profileId?: string;
  accountLabel?: string;
  detail?: string;
  userAction?: string;
}

export interface ClassifyRunnerAuthRequiredInput {
  error?: unknown;
  errorCode?: string;
  errorUserAction?: string;
  runner: string;
  node: string;
  profileId?: string;
  accountLabel?: string;
  detail?: string;
}

export interface NativeRunnerAuthPreflightInput {
  runner: string;
  executionNodeId: string;
  executable?: string;
  env?: Record<string, string>;
  unsetEnv?: readonly string[];
  accountLabel?: string;
}

export interface NativeRunnerAuthPreflightDeps {
  observe?: (
    input: NativeRunnerAuthPreflightInput,
  ) => Promise<NativeAccountObservation | null | undefined>;
}

/** Build the canonical structured auth error naming the node, account/profile, and CLI login command. */
export function createRunnerAuthRequiredError(
  input: CreateRunnerAuthRequiredErrorInput,
): GatewayMethodError {
  const runner = normalizeRunner(input.runner);
  const login = nativeRunnerLoginSpec(runner);
  const loginCommand = formatRunnerLoginCommand(runner, login);
  const details: RunnerAuthRequiredDetails = {
    runner,
    node: input.node,
    loginCommand,
    ...(input.profileId ? { profileId: input.profileId } : {}),
    ...(input.accountLabel ? { accountLabel: input.accountLabel } : {}),
    ...(input.detail ? { detail: input.detail } : {}),
  };
  return new GatewayMethodError(
    RUNNER_AUTH_REQUIRED_CODE,
    formatRunnerAuthMessage({
      runner,
      node: input.node,
      profileId: input.profileId,
      accountLabel: input.accountLabel,
      detail: input.detail,
    }),
    {
      userAction:
        input.userAction ??
        formatRunnerAuthUserAction(runner, input.node, login, {
          profileId: input.profileId,
          accountLabel: input.accountLabel,
        }),
      details,
    },
  );
}

/**
 * Classify a native runner startup/exit failure into RUNNER_AUTH_REQUIRED strictly from
 * structured auth signals (`RUNNER_AUTH_REQUIRED` errorCode/code or ACP `-32000`).
 * Never derives auth status by regex-matching free-form stderr or stdout diagnostics.
 */
export function classifyRunnerAuthRequiredError(
  input: ClassifyRunnerAuthRequiredInput,
): GatewayMethodError | undefined {
  const structuredDetail = detectNativeAuthFailureDetail({ error: input.error });
  const hasStructuredCode = input.errorCode === RUNNER_AUTH_REQUIRED_CODE;
  if (!hasStructuredCode && !structuredDetail) return undefined;
  const detail =
    structuredDetail ??
    input.detail ??
    (input.error instanceof Error ? input.error.message : undefined);
  return createRunnerAuthRequiredError({
    runner: input.runner,
    node: input.node,
    profileId: input.profileId,
    accountLabel: input.accountLabel,
    detail,
    userAction: input.errorUserAction,
  });
}

export async function observeNativeRunnerAuth(
  input: NativeRunnerAuthPreflightInput,
): Promise<NativeAccountObservation | null> {
  const runner = normalizeRunner(input.runner);
  const definition = Object.hasOwn(nativeRunnerDefinitions, runner)
    ? nativeRunnerDefinitions[runner]
    : undefined;
  if (!definition?.account.observe) return null;
  if (input.executionNodeId === 'local') {
    const mergedEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const key of input.unsetEnv ?? []) delete mergedEnv[key];
    if (input.env) Object.assign(mergedEnv, input.env);
    const probeOptions: NativeAccountProbeOptions = {
      cwd: '/',
      ...(input.executable?.trim() ? { executable: input.executable.trim() } : {}),
      ...(input.env || input.unsetEnv?.length ? { env: mergedEnv } : {}),
    };
    return definition.account.observe(probeOptions);
  }
  const node = getNode(input.executionNodeId);
  if (!node) return null;
  const result = await observeRemoteRunnerAccount(
    node,
    runner as NativeAccountObservation['runner'],
    input.executable,
    input.env,
    input.unsetEnv,
  );
  return result.observation ?? null;
}

/**
 * Preflight native runner authentication before admitting a fresh managed review or dev launch.
 * Only an authoritative `signed-out` observation refuses launch; unavailable/transient probes
 * fall through to launch-time error classification so offline or custom setups never false-fail.
 */
export async function assertNativeRunnerAuthReady(
  input: NativeRunnerAuthPreflightInput,
  deps: NativeRunnerAuthPreflightDeps = {},
): Promise<void> {
  const runner = normalizeRunner(input.runner);
  const observe = deps.observe ?? observeNativeRunnerAuth;
  const observation = await observe({ ...input, runner });
  if (observation?.login === 'signed-out') {
    throw createRunnerAuthRequiredError({
      runner,
      node: input.executionNodeId,
      accountLabel: input.accountLabel,
      detail: 'CLI is not signed in',
    });
  }
}
