/** Runs a runner's own account operations on one seat, on the host that holds its login. */
import type { NativeAccountProbeOptions } from '@farmslot/agent-runtime/native/account-types';
import { nativeRunnerDefinitions } from '@farmslot/agent-runtime/native/registry';
import type {
  NativeAccountObservation,
  NativeAccountResetResult,
  RunnerResetSupport,
} from '@farmslot/protocol';
import { resolveRunnerPath } from '@farmslot/slot-config';

import type { loadSlotVars } from '../core/config.js';
import { isLocal } from '../core/locality.js';
import { type ConnectedNode, getNode } from '../fleet/machine-registry.js';

import { hostListProviderSeats } from './provider-account-host.js';
import { AMBIENT_ACCOUNT_LABEL, type ConfiguredProviderSeat } from './provider-accounts.js';
import { observeRemoteRunnerAccount, useRemoteRunnerReset } from './remote-runner-account.js';

export type SlotVars = Awaited<ReturnType<typeof loadSlotVars>>;

/** One seat to probe. A null `configured` is the login the host uses without a binding. */
export interface SeatBinding {
  label: string;
  configured: ConfiguredProviderSeat | null;
}

/** What the operator confirmed, for the host that spends the credit. */
export interface SeatResetRequest {
  expectedIdentity: string;
  idempotencyKey: string;
  creditId?: string;
}

export function runnerAccount(runner: string) {
  return Object.hasOwn(nativeRunnerDefinitions, runner)
    ? nativeRunnerDefinitions[runner]!.account
    : undefined;
}

/** Seats by dispatch label: an account configured as `ambient` replaces the implicit host login. */
export async function seatBindings(vars: SlotVars, runner: string): Promise<SeatBinding[]> {
  const configured = (await hostListProviderSeats({ vars, provider: runner })).map((seat) => ({
    label: seat.label,
    configured: seat,
  }));
  return configured.some((seat) => seat.label === AMBIENT_ACCOUNT_LABEL)
    ? configured
    : [{ label: AMBIENT_ACCOUNT_LABEL, configured: null }, ...configured];
}

/** The seat's execution context: in this process for its own host, else what the node needs. */
export type SeatTarget =
  | { probe: NativeAccountProbeOptions }
  | {
      node: ConnectedNode;
      executable?: string;
      env: Record<string, string>;
      unset: readonly string[];
    }
  | { error: string };

function seatTarget(vars: SlotVars, runner: string, { configured: seat }: SeatBinding): SeatTarget {
  const account = nativeRunnerDefinitions[runner]!.account;
  if (seat && !seat.directory) return { error: 'quota unavailable: credential file not found' };
  const unset = seat ? account.unset : [];
  const executable = resolveRunnerPath(vars, runner).trim() || undefined;
  if (isLocal(vars.host, vars.machine)) {
    // Legacy credential-home accounts deliberately symlink auth.json for probe isolation;
    // do not run Codex native shadow-home materialization (which refuses symlinked auth.json) on them.
    const profile = seat?.directory
      ? runner === 'codex' && seat.kind === 'account'
        ? { CODEX_HOME: seat.directory }
        : account.environment(seat.directory)
      : {};
    const env: NodeJS.ProcessEnv = { ...process.env, ...vars.machineEnv };
    for (const name of unset) delete env[name];
    return {
      probe: { cwd: '/', ...(executable ? { executable } : {}), env: { ...env, ...profile } },
    };
  }
  // Never call local `account.environment()` on remote paths (would materialize shadow dirs on gateway).
  const remoteProfile = seat?.directory
    ? runner === 'codex'
      ? { CODEX_HOME: seat.directory }
      : runner === 'claude'
        ? {
            CLAUDE_CONFIG_DIR: seat.directory,
            CLAUDE_SECURESTORAGE_CONFIG_DIR: seat.directory,
          }
        : account.environment(seat.directory)
    : {};
  const node = getNode(vars.machine);
  if (node?.observationCapabilities?.runnerAccounts !== 1) return { error: 'node-not-connected' };
  return {
    node,
    ...(executable ? { executable } : {}),
    env: { ...vars.machineEnv, ...remoteProfile },
    unset,
  };
}

export async function observeSeat(
  vars: SlotVars,
  runner: string,
  binding: SeatBinding,
  { resetDetails = false }: { resetDetails?: boolean } = {},
): Promise<{ observation?: NativeAccountObservation; error?: string }> {
  const target = seatTarget(vars, runner, binding);
  if ('error' in target) return target;
  const details = resetDetails ? { resetDetails } : {};
  if ('probe' in target)
    return {
      observation: await nativeRunnerDefinitions[runner]!.account.observe({
        ...target.probe,
        quota: true,
        ...details,
      }),
    };
  const { node, executable, env, unset } = target;
  return observeRemoteRunnerAccount(node, runner, executable, env, unset, true, resetDetails);
}

/** Whether `machine` can spend a banked reset for the runner; undefined when no host can. */
export function resetSupport(
  vars: Pick<SlotVars, 'host' | 'machine'>,
  runner: string,
): RunnerResetSupport | undefined {
  if (!runnerAccount(runner)?.useReset) return undefined;
  if (isLocal(vars.host, vars.machine)) return 'ready';
  const node = getNode(vars.machine);
  if (!node) return undefined;
  return node.observationCapabilities?.accountResets === 1 ? 'ready' : 'node-outdated';
}

export async function useSeatReset(
  vars: SlotVars,
  runner: string,
  binding: SeatBinding,
  request: SeatResetRequest,
): Promise<NativeAccountResetResult> {
  const useReset = runnerAccount(runner)?.useReset;
  const target = seatTarget(vars, runner, binding);
  if (!useReset || 'error' in target) return { status: 'refused', reason: 'unavailable' };
  return 'probe' in target
    ? useReset({ ...target.probe, ...request })
    : useRemoteRunnerReset(target.node, runner, target, request);
}
