import type { NativeAccountProbeOptions } from '@farmslot/agent-runtime/native/account-types';
import { nativeRunnerDefinitions } from '@farmslot/agent-runtime/native/registry';
import {
  isResetCreditId,
  type NativeAccountObservation,
  type NativeAccountResetResult,
} from '@farmslot/protocol';

import { resolveLoginEnvironment, SHELL_BOOKKEEPING_ENV } from './exec.js';
import { requireString } from './request-params.js';

function runnerAccount(runner: unknown) {
  return typeof runner === 'string' && Object.hasOwn(nativeRunnerDefinitions, runner)
    ? nativeRunnerDefinitions[runner]?.account
    : undefined;
}

function invalidParams(message: string): Error {
  return Object.assign(new Error(message), { code: 'INVALID_PARAMS' });
}

/** Where a seat's runner runs: the node's login environment with the seat's own variables. */
async function probeContext(
  params: Record<string, unknown>,
  resolveEnv: () => Promise<NodeJS.ProcessEnv>,
): Promise<NativeAccountProbeOptions> {
  const cwd = typeof params.cwd === 'string' && params.cwd.trim() ? params.cwd.trim() : '/';
  const executable =
    typeof params.executable === 'string' && params.executable.trim()
      ? params.executable.trim()
      : undefined;
  const loginEnv = await resolveEnv();
  const env: NodeJS.ProcessEnv = { ...process.env, ...loginEnv };
  for (const name of SHELL_BOOKKEEPING_ENV) delete env[name];
  if (Array.isArray(params.unsetEnv)) {
    for (const key of params.unsetEnv) {
      if (typeof key === 'string') delete env[key];
    }
  }
  if (params.env && typeof params.env === 'object' && !Array.isArray(params.env)) {
    for (const [key, value] of Object.entries(params.env as Record<string, unknown>)) {
      if (typeof value === 'string') env[key] = value;
    }
  }
  return { cwd, ...(executable ? { executable } : {}), env };
}

/**
 * Observe a native runner's account login status on this execution node using the
 * shared runtime observer (structured protocol probe with verified child cleanup)
 * and the node's operator login environment.
 */
export async function observeNodeNativeAccount(
  params: Record<string, unknown>,
  resolveEnv: () => Promise<NodeJS.ProcessEnv> = resolveLoginEnvironment,
): Promise<NativeAccountObservation> {
  const account = runnerAccount(params.runner);
  if (!account)
    throw invalidParams(`Unsupported native account observer runner: ${String(params.runner)}`);
  return account.observe({
    ...(await probeContext(params, resolveEnv)),
    ...(params.quota === true ? { quota: true } : {}),
    ...(params.resetDetails === true ? { resetDetails: true } : {}),
  });
}

/** Spend one banked reset of the login on this node, if it is still the one the operator confirmed. */
export async function useNodeAccountReset(
  params: Record<string, unknown>,
  resolveEnv: () => Promise<NodeJS.ProcessEnv> = resolveLoginEnvironment,
): Promise<NativeAccountResetResult> {
  const account = runnerAccount(params.runner);
  if (!account?.useReset)
    throw invalidParams(`Runner has no account resets: ${String(params.runner)}`);
  if (params.creditId !== undefined && !isResetCreditId(params.creditId))
    throw invalidParams('Invalid reset credit');
  const expectedIdentity = requireString(params, 'expectedIdentity');
  const idempotencyKey = requireString(params, 'idempotencyKey');
  return account.useReset({
    ...(await probeContext(params, resolveEnv)),
    expectedIdentity,
    idempotencyKey,
    ...(params.creditId ? { creditId: params.creditId } : {}),
  });
}

/** The node's two account methods; only `useReset` changes anything. */
export function nodeAccountRequest(
  method: 'native.account.observe' | 'native.account.useReset',
  params: Record<string, unknown>,
): Promise<NativeAccountObservation | NativeAccountResetResult> {
  return method === 'native.account.useReset'
    ? useNodeAccountReset(params)
    : observeNodeNativeAccount(params);
}
