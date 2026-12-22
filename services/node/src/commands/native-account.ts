import { withoutSecrets } from '@farmslot/agent-runtime/native/manager/environment';
import { nativeRunnerDefinitions } from '@farmslot/agent-runtime/native/registry';
import type { NativeAccountObservation } from '@farmslot/protocol';

import { resolveLoginEnvironment, SHELL_BOOKKEEPING_ENV } from './exec.js';

/**
 * Observe a native runner's account login status on this execution node using the
 * shared runtime observer (structured protocol probe with verified child cleanup)
 * and the node's operator login environment.
 */
export async function observeNodeNativeAccount(
  params: Record<string, unknown>,
  resolveEnv: () => Promise<NodeJS.ProcessEnv> = resolveLoginEnvironment,
): Promise<NativeAccountObservation> {
  const runner = params.runner;
  const observer =
    typeof runner === 'string' && Object.hasOwn(nativeRunnerDefinitions, runner)
      ? nativeRunnerDefinitions[runner]?.account.observe
      : undefined;
  if (!observer) {
    throw Object.assign(
      new Error(`Unsupported native account observer runner: ${String(params.runner)}`),
      {
        code: 'INVALID_PARAMS',
      },
    );
  }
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
  return observer({
    cwd,
    ...(executable ? { executable } : {}),
    ...(params.quota === true ? { quota: true } : {}),
    // The probe starts the runner's own CLI: this node's gateway credential stays out of it.
    env: withoutSecrets(env),
  });
}
