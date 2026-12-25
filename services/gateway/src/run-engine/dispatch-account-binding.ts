import {
  nativeProfileScopeToPrivacyTier,
  parsePrivacyTier,
  type PrivacyTier,
  type Run,
} from '@farmslot/protocol';

import { loadProjectVars, type loadSlotVars } from '../core/config.js';
import {
  hostListEligibleLabels,
  hostListProviderSeats,
  hostResolveProviderAccount,
} from '../runners/provider-account-host.js';
import {
  getRunnerStatusProvider,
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

export async function inferSeatPrivacyTier(options: {
  explicitTier: PrivacyTier | undefined;
  vars: SlotVars;
  runnerId: string;
  preferredLabel?: string | null;
}): Promise<PrivacyTier | undefined> {
  if (options.explicitTier !== undefined) return options.explicitTier;
  if (!getRunnerStatusProvider(options.runnerId)?.supportsAccountBinding) return undefined;
  const label =
    options.preferredLabel?.trim() ||
    (
      await hostResolveProviderAccount({
        vars: options.vars,
        slotId: options.vars.slotId,
        provider: options.runnerId,
      })
    ).label;
  if (!label) return undefined;
  const seats = await hostListProviderSeats({ vars: options.vars, provider: options.runnerId });
  const matched = seats.find((seat) => seat.label === label);
  if (!matched?.scope) return undefined;
  return nativeProfileScopeToPrivacyTier(matched.scope);
}

export async function resolveDispatchBindingPrivacyTier(
  run: Pick<Run, 'project' | 'privacyTier' | 'nativeProfile' | 'metrics'>,
  slotVars?: SlotVars,
  runnerId?: string,
): Promise<PrivacyTier | undefined> {
  const project = await loadProjectVars(run.project);
  const explicit = resolveEffectiveRunPrivacyTier(run, project.projectJson.privacy_tier);
  if (explicit !== undefined || !slotVars || !runnerId) return explicit;
  return inferSeatPrivacyTier({
    explicitTier: explicit,
    vars: slotVars,
    runnerId,
    preferredLabel: run.nativeProfile?.profileId ?? run.metrics?.providerAccountLabel,
  });
}

export function initialNativeFallbackAccountLabel(
  run: Pick<Run, 'transport' | 'nativeProfile' | 'metrics'>,
  supportsAccountBinding: boolean,
): string | undefined {
  if (run.transport !== 'native' || run.nativeProfile || !supportsAccountBinding) return undefined;
  return run.metrics.providerAccountLabel?.trim() || undefined;
}

/**
 * Select the initial bound account label for a dispatch attempt, honoring any
 * operator-approved fallback account label (`run.metrics.providerAccountLabel`)
 * while strictly enforcing the run/project privacy tier. Evaluates the primary
 * binding independently so an explicit empty `failoverPool: []` still launches
 * a healthy primary seat while blocking rotation when that seat is exhausted,
 * and unbound slots still prefer configured named accounts over implicit ambient.
 */
export async function selectInitialDispatchAccountLabel(options: {
  run: Run;
  slotVars: SlotVars;
  runnerId: string;
  privacyTier: PrivacyTier | undefined;
}): Promise<string> {
  const { run, slotVars, runnerId, privacyTier } = options;
  const approvedLabel = run.metrics.providerAccountLabel?.trim() || null;
  const eligible = await listRunnerFailoverCandidates({
    vars: slotVars,
    runnerId,
    privacyTier,
  });
  if (approvedLabel && eligible.includes(approvedLabel)) {
    return approvedLabel;
  }
  const selected = await resolveRunnerAccountForDispatch({
    vars: slotVars,
    runnerId,
    slotId: run.slotId!,
    forcedLabel: approvedLabel,
    privacyTier,
  });
  if (selected?.bind.accountLabel) {
    if (
      !eligible.length ||
      eligible.includes(selected.bind.accountLabel) ||
      !selected.account.ambient
    ) {
      return selected.bind.accountLabel;
    }
    return eligible[0]!;
  }
  if (eligible.length) {
    return eligible[0]!;
  }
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
