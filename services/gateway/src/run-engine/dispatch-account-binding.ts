import {
  nativeProfileScopeToPrivacyTier,
  parsePrivacyTier,
  type PrivacyTier,
  type Run,
} from '@farmslot/protocol';

import { loadProjectVars, type loadSlotVars } from '../core/config.js';
import { hostListEligibleLabels, hostListProviderSeats } from '../runners/provider-account-host.js';
import {
  listRunnerFailoverCandidates,
  resolveRunnerAccountForDispatch,
} from '../runners/status-provider.js';
import { createNoEligibleProviderAccountError } from '../runners/usage-limit-error.js';

type SlotVars = Awaited<ReturnType<typeof loadSlotVars>>;

export function resolveEffectiveRunPrivacyTier(
  run: Pick<Run, 'privacyTier' | 'project'> | null | undefined,
  rawProjectPrivacyTier: unknown,
): PrivacyTier | undefined {
  const projectTier = parsePrivacyTier(
    rawProjectPrivacyTier,
    `${run?.project ?? 'project'}: privacy_tier`,
  );
  const runTier = run?.privacyTier;
  if (runTier === 'local' || projectTier === 'local') return 'local';
  if (runTier && projectTier && runTier !== projectTier) return 'local';
  return runTier ?? projectTier;
}

export async function resolveDispatchBindingPrivacyTier(
  run: Pick<Run, 'project' | 'privacyTier' | 'nativeProfile' | 'metrics'>,
  slotVars?: SlotVars,
  runnerId?: string,
): Promise<PrivacyTier | undefined> {
  const project = await loadProjectVars(run.project);
  const explicit = resolveEffectiveRunPrivacyTier(run, project.projectJson.privacy_tier);
  if (explicit !== undefined || !slotVars || !runnerId) return explicit;
  const currentLabel =
    run.nativeProfile?.profileId?.trim() || run.metrics?.providerAccountLabel?.trim();
  if (!currentLabel) return undefined;
  const seats = await hostListProviderSeats({ vars: slotVars, provider: runnerId });
  const matched = seats.find((seat) => seat.label === currentLabel);
  if (!matched?.scope) return undefined;
  const seatTier = nativeProfileScopeToPrivacyTier(matched.scope);
  return seatTier === 'employer' ? 'employer' : undefined;
}

/**
 * Select the initial bound account label for a dispatch attempt, honoring any
 * operator-approved fallback account label (`run.metrics.providerAccountLabel`)
 * while strictly enforcing the run/project privacy tier.
 */
export async function selectInitialDispatchAccountLabel(options: {
  run: Run;
  slotVars: SlotVars;
  runnerId: string;
  privacyTier: PrivacyTier | undefined;
}): Promise<string> {
  const { run, slotVars, runnerId, privacyTier } = options;
  const eligible = await listRunnerFailoverCandidates({
    vars: slotVars,
    runnerId,
    privacyTier,
  });
  if (!eligible.length) {
    const listed = await hostListEligibleLabels({
      vars: slotVars,
      provider: runnerId,
      privacyTier,
    });
    throw createNoEligibleProviderAccountError({
      triedLabels: listed.all.length ? listed.all : ['ambient'],
      earliestExpiry: listed.earliestExpiry,
      provider: runnerId,
    });
  }
  const approvedLabel = run.metrics.providerAccountLabel?.trim() || null;
  if (approvedLabel && eligible.includes(approvedLabel)) {
    return approvedLabel;
  }
  const preferred = await resolveRunnerAccountForDispatch({
    vars: slotVars,
    runnerId,
    slotId: run.slotId!,
    forcedLabel: approvedLabel,
    privacyTier,
  });
  const preferredLabel = preferred?.bind.accountLabel;
  return preferredLabel && eligible.includes(preferredLabel) ? preferredLabel : eligible[0]!;
}
