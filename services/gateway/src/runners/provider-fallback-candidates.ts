/**
 * Providers on one machine that could take over a run, before any privacy check:
 * personal seats with their live quota, and Pi/OpenCode models the node lists.
 */
import type {
  MachineProviderAccountsSnapshot,
  ProviderFallbackQuota,
  ProviderFallbackTarget,
  ProviderRunnerAccountStatus,
  ProviderRunnerUsageMirror,
} from '@farmslot/protocol';

import { nodeModelCatalogs } from './model-catalog.js';
import { dispatchProvider, MODEL_PROVIDER_TIERS } from './provider-account-select.js';
import {
  runnerHasNativeTransport,
  runnerModelNodeBlocker,
  runnerRequiresAccountResolvedModel,
  runnerRequiresNativeTransport,
  runnerSupportsModel,
} from './registry.js';
import { getRunnerStatusProvider } from './status-provider.js';
import { describeVisibleModels } from './visible-models.js';

/** Personal vendors offered as targets, in card order. */
const PERSONAL_TARGET_RUNNERS = ['codex', 'claude', 'antigravity', 'cursor'] as const;
const MODEL_PROVIDER_RUNNERS = ['pi', 'opencode'] as const;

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
  return PERSONAL_TARGET_RUNNERS.flatMap((runner) => {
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
function modelProviderTargets(
  machine: string,
  transport: Transport,
  requestedRunner: string,
): ProviderFallbackTarget[] {
  const runners = [...MODEL_PROVIDER_RUNNERS]
    .filter((runner) => supportsTransport(runner, transport))
    // Staying on the same runner keeps the rest of the run's setup unchanged.
    .sort((a, b) => Number(b === requestedRunner) - Number(a === requestedRunner));
  const targets: ProviderFallbackTarget[] = [];
  for (const runner of runners) {
    const listed = nodeModelCatalogs.pickerListing(runner, machine) ?? [];
    const visible = describeVisibleModels(runner);
    const preferred = [visible.defaultModel, ...visible.models].filter((id) => listed.includes(id));
    for (const [provider, tier] of MODEL_PROVIDER_TIERS) {
      if (targets.some((target) => target.provider === provider)) continue;
      const models = [...new Set([...preferred, ...listed])].filter(
        (id) => id.startsWith(`${provider}/`) && runnerSupportsModel(runner, id),
      );
      for (const model of tier === 'local' ? models : models.slice(0, 1)) {
        const id = `${PROVIDER_FALLBACK_ACTION_PREFIX}${runner}:${model}`;
        targets.push({ id, runner, model, provider, tier });
      }
    }
  }
  return targets;
}

export function collectProviderFallbackCandidates(input: {
  machine: string;
  transport: Transport;
  requestedRunner: string;
  snapshot: MachineProviderAccountsSnapshot | undefined;
  nowMs?: number;
}): ProviderFallbackTarget[] {
  return [
    ...personalTargets(input.snapshot, input.transport, input.nowMs ?? Date.now()),
    ...modelProviderTargets(input.machine, input.transport, input.requestedRunner),
  ];
}
