/**
 * Providers on one machine that could take over a run, before any privacy check:
 * personal seats with their live quota, and the Pi models the node lists.
 */
import {
  type MachineProviderAccountsSnapshot,
  type ProviderFallbackQuota,
  type ProviderFallbackTarget,
  type ProviderRunnerAccountStatus,
  type ProviderRunnerUsageMirror,
  RUNNER_MODEL_PROVIDERS,
} from '@farmslot/protocol';

import { nodeModelCatalogs } from './model-catalog.js';
import { dispatchProvider } from './provider-account-select.js';
import {
  KNOWN_RUNNERS,
  runnerHasNativeTransport,
  runnerModelNodeBlocker,
  runnerRequiresAccountResolvedModel,
  runnerRequiresNativeTransport,
  runnerSupportsModel,
} from './registry.js';
import { getRunnerStatusProvider } from './status-provider.js';
import { describeVisibleModels } from './visible-models.js';

/** The runner whose model providers are offered: the one whose addresses a node can report. */
const MODEL_PROVIDER_RUNNER = 'pi';

export const PROVIDER_FALLBACK_ACTION_PREFIX = 'fallback:';

type Transport = 'tmux' | 'native';

function supportsTransport(runner: string, transport: Transport): boolean {
  return transport === 'native'
    ? runnerHasNativeTransport(runner)
    : !runnerRequiresNativeTransport(runner);
}

/** The window that limits the seat: the one with the least left. */
export function seatQuota(usage: ProviderRunnerUsageMirror): ProviderFallbackQuota {
  const windows = (usage.windows ?? []).filter((window) => window.remainingPercent !== null);
  const tightest = windows.sort((a, b) => a.remainingPercent! - b.remainingPercent!)[0] ?? usage;
  return {
    remainingPercent: tightest.remainingPercent,
    resetsAt: tightest.resetsAt,
    checkedAt: usage.observedAt ?? null,
  };
}

function spent(quota: ProviderFallbackQuota, nowMs: number): boolean {
  return (
    quota.remainingPercent !== null &&
    quota.remainingPercent <= 0 &&
    (!quota.resetsAt || Date.parse(quota.resetsAt) > nowMs)
  );
}

/**
 * The seat a dispatch to this runner could use now; null when none can. Only a runner that
 * binds accounts can move past its active seat.
 */
export function usableSeat(
  row: ProviderRunnerAccountStatus,
  canRebind: boolean,
  nowMs: number,
): { label: string | null; quota: ProviderFallbackQuota | null } | null {
  if (row.status !== 'bound' && row.status !== 'ambient') return null;
  const cooling = new Set(row.cooling?.map((entry) => entry.label));
  if (!row.seats?.length) {
    if (row.activeLabel && cooling.has(row.activeLabel)) return null;
    const quota = row.usage ? seatQuota(row.usage) : null;
    return quota && spent(quota, nowMs) ? null : { label: row.activeLabel, quota };
  }
  const seats = row.seats
    .filter((seat) => canRebind || seat.seat?.active)
    .map((seat) => ({
      label: seat.seat?.profile ?? row.activeLabel,
      active: Boolean(seat.seat?.active),
      quota: seatQuota(seat),
    }))
    .filter((seat) => !(seat.label && cooling.has(seat.label)) && !spent(seat.quota, nowMs))
    .sort(
      (a, b) =>
        Number(b.active) - Number(a.active) ||
        (b.quota.remainingPercent ?? -1) - (a.quota.remainingPercent ?? -1),
    );
  return seats[0] ?? null;
}

function personalTargets(
  snapshot: MachineProviderAccountsSnapshot | undefined,
  transport: Transport,
  nowMs: number,
): ProviderFallbackTarget[] {
  if (!snapshot || snapshot.reachable === false) return [];
  return Object.values(KNOWN_RUNNERS).flatMap(({ id: runner, personalSeat }) => {
    if (!personalSeat?.offered) return [];
    const row = snapshot.runners.find((entry) => entry.runner === runner);
    if (!row || !supportsTransport(runner, transport)) return [];
    const canRebind =
      transport === 'tmux' && Boolean(getRunnerStatusProvider(runner)?.supportsAccountBinding);
    const seat = usableSeat(row, canRebind, nowMs);
    if (!seat) return [];
    const model = describeVisibleModels(runner).defaultModel || null;
    if (!model && runnerRequiresAccountResolvedModel(runner)) return [];
    if (model && runnerModelNodeBlocker(runner, model, snapshot.machine, transport)) return [];
    const { tier } = dispatchProvider(runner, model);
    if (!tier) return [];
    return [
      {
        id: `${PROVIDER_FALLBACK_ACTION_PREFIX}${runner}`,
        runner,
        model,
        provider: runner,
        tier,
        ...(seat.label ? { accountLabel: seat.label } : {}),
        ...(seat.quota
          ? {
              quota: {
                ...seat.quota,
                checkedAt: (seat.quota.checkedAt ?? snapshot.checkedAt) || null,
              },
            }
          : {}),
      },
    ];
  });
}

/**
 * Models this machine's own catalog lists. A self-hosted provider offers all of them: its catalog
 * is configuration, and only the operator knows which one the hardware is serving now.
 */
function modelProviderTargets(machine: string, transport: Transport): ProviderFallbackTarget[] {
  // A native session launches without the worker extension, so only its own registry counts.
  const listed =
    (transport === 'native'
      ? nodeModelCatalogs.nativeListing(MODEL_PROVIDER_RUNNER, machine)
      : nodeModelCatalogs.pickerListing(MODEL_PROVIDER_RUNNER, machine)) ?? [];
  const visible = describeVisibleModels(MODEL_PROVIDER_RUNNER);
  const preferred = [visible.defaultModel, ...visible.models].filter((id) => listed.includes(id));
  const ordered = [...new Set([...preferred, ...listed])].filter((id) =>
    runnerSupportsModel(MODEL_PROVIDER_RUNNER, id),
  );
  return [...RUNNER_MODEL_PROVIDERS].flatMap(([provider, { tier }]) => {
    if (!tier) return [];
    const models = ordered.filter((id) => id.startsWith(`${provider}/`));
    return (tier === 'local' ? models : models.slice(0, 1)).map((model) => ({
      id: `${PROVIDER_FALLBACK_ACTION_PREFIX}${MODEL_PROVIDER_RUNNER}:${model}`,
      runner: MODEL_PROVIDER_RUNNER,
      model,
      provider,
      tier,
    }));
  });
}

export function collectProviderFallbackCandidates(input: {
  machine: string;
  transport: Transport;
  snapshot: MachineProviderAccountsSnapshot | undefined;
  nowMs?: number;
}): ProviderFallbackTarget[] {
  return [
    ...personalTargets(input.snapshot, input.transport, input.nowMs ?? Date.now()),
    ...modelProviderTargets(input.machine, input.transport),
  ];
}
