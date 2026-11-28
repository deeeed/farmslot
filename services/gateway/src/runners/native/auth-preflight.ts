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
import { sendNodeRequest } from '../../fleet/node-rpc.js';
import { normalizeRunner } from '../registry.js';

export interface RunnerAuthRequiredDetails {
  runner: string;
  node: string;
  loginCommand: string;
  detail?: string;
}

export interface CreateRunnerAuthRequiredErrorInput {
  runner: string;
  node: string;
  detail?: string;
}

export interface ClassifyRunnerAuthRequiredInput {
  error?: unknown;
  runner: string;
  node: string;
  stderrTail?: readonly string[];
  stdoutLines?: readonly string[];
}

export interface NativeRunnerAuthPreflightInput {
  runner: string;
  executionNodeId: string;
  executable?: string;
  env?: Record<string, string>;
  profileDirectory?: string;
}

export interface NativeRunnerAuthPreflightDeps {
  observe?: (
    input: NativeRunnerAuthPreflightInput,
  ) => Promise<NativeAccountObservation | null | undefined>;
}

const AUTH_PREFLIGHT_TIMEOUT_MS = 15_000;

function isNativeAccountObservation(
  value: unknown,
  runner: string,
): value is NativeAccountObservation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Partial<NativeAccountObservation>;
  return (
    candidate.runner === runner &&
    typeof candidate.installed === 'boolean' &&
    (candidate.login === 'authenticated' ||
      candidate.login === 'signed-out' ||
      candidate.login === 'unavailable')
  );
}

/** Build the canonical structured auth error naming the node and CLI login command. */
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
    ...(input.detail ? { detail: input.detail } : {}),
  };
  return new GatewayMethodError(
    RUNNER_AUTH_REQUIRED_CODE,
    formatRunnerAuthMessage({ runner, node: input.node, detail: input.detail }),
    {
      userAction: formatRunnerAuthUserAction(runner, input.node, login),
      details,
    },
  );
}

/**
 * Classify a native runner startup/exit failure into RUNNER_AUTH_REQUIRED when structured
 * protocol errors (e.g. ACP -32000) or terminal stderr/stdout diagnostics prove sign-in is required.
 */
export function classifyRunnerAuthRequiredError(
  input: ClassifyRunnerAuthRequiredInput,
): GatewayMethodError | undefined {
  const detail = detectNativeAuthFailureDetail({
    error: input.error,
    stderrTail: input.stderrTail,
    stdoutLines: input.stdoutLines,
  });
  if (!detail) return undefined;
  return createRunnerAuthRequiredError({
    runner: input.runner,
    node: input.node,
    detail,
  });
}

function preflightEnvForRunner(
  runner: string,
  baseEnv?: Record<string, string>,
  profileDirectory?: string,
): Record<string, string> | undefined {
  const definition = Object.hasOwn(nativeRunnerDefinitions, runner)
    ? nativeRunnerDefinitions[runner]
    : undefined;
  if (!profileDirectory || !definition) return baseEnv;
  const env: Record<string, string> = { ...baseEnv };
  for (const key of definition.account.unset) delete env[key];
  return { ...env, ...definition.account.environment(profileDirectory, process.env) };
}

async function observeNativeRunnerAuth(
  input: NativeRunnerAuthPreflightInput,
): Promise<NativeAccountObservation | null> {
  const runner = normalizeRunner(input.runner);
  const definition = Object.hasOwn(nativeRunnerDefinitions, runner)
    ? nativeRunnerDefinitions[runner]
    : undefined;
  if (!definition?.account.observe) return null;
  const env = preflightEnvForRunner(runner, input.env, input.profileDirectory);
  if (input.executionNodeId === 'local') {
    const probeOptions: NativeAccountProbeOptions = {
      cwd: '/',
      ...(input.executable?.trim() ? { executable: input.executable.trim() } : {}),
      ...(env ? { env: { ...process.env, ...env } } : {}),
    };
    return definition.account.observe(probeOptions);
  }
  const node = getNode(input.executionNodeId);
  if (!node) return null;
  try {
    const response = await sendNodeRequest(
      node,
      'native.account.observe',
      {
        runner,
        cwd: '/',
        ...(input.executable?.trim() ? { executable: input.executable.trim() } : {}),
        ...(env ? { env } : {}),
      },
      { timeout: AUTH_PREFLIGHT_TIMEOUT_MS, requireSameConnection: true },
    );
    return isNativeAccountObservation(response, runner) ? response : null;
  } catch {
    // Nodes without native.account.observe or transient probe failures defer to launch-time error classification.
    return null;
  }
}

/**
 * Preflight native runner authentication before admitting a managed review or dev round.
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
      detail: 'CLI is not signed in',
    });
  }
}
