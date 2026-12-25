// The registered native profile a fallback target names, re-checked on its node.
import {
  Methods,
  type NativeProfileListResult,
  type NativeProfileReference,
  nativeProfileScopeToPrivacyTier,
  privacyTierAllows,
  type ProviderFallbackTarget,
  type Run,
} from '@farmslot/protocol';

import { loadSlotVars } from '../core/config.js';
import { isLocal } from '../core/locality.js';
import { routeNativeExecution } from '../runners/native/node.js';
import { hostListProviderSeats } from '../runners/provider-account-host.js';
import { AMBIENT_ACCOUNT_LABEL } from '../runners/provider-accounts.js';
import { normalizeRunner } from '../runners/registry.js';

import { resolveDispatchBindingPrivacyTier } from './dispatch-account-binding.js';

/** Undefined when the target is the node's own login or a legacy account label. */
export async function resolveNativeFallbackProfile(
  run: Run,
  target: ProviderFallbackTarget,
): Promise<NativeProfileReference | undefined> {
  if (run.transport !== 'native') return run.nativeProfile;
  const vars = run.slotId ? await loadSlotVars(run.slotId) : undefined;
  const effectiveTier = await resolveDispatchBindingPrivacyTier(
    run,
    vars,
    normalizeRunner(run.metrics.runner),
  );
  const label = target.accountLabel?.trim();
  if (!label) {
    if (
      effectiveTier !== undefined &&
      target.tier &&
      !privacyTierAllows(effectiveTier, target.tier)
    ) {
      throw new Error(
        `Fallback target tier "${target.tier}" is not permitted for privacy tier "${effectiveTier}"`,
      );
    }
    return undefined;
  }
  if (label === AMBIENT_ACCOUNT_LABEL) {
    if (effectiveTier !== undefined && !privacyTierAllows(effectiveTier, 'personal')) {
      throw new Error(
        `Fallback ambient account is not permitted for privacy tier "${effectiveTier}"`,
      );
    }
    return undefined;
  }
  const owner = run.nativeOwnerPrincipalId;
  if (!owner || !vars) {
    throw new Error(`Cannot bind native fallback profile "${label}" without run owner and slot`);
  }
  const executionNodeId = isLocal(vars.host, vars.machine) ? 'local' : vars.machine;
  const listed = (await routeNativeExecution(owner, Methods.NATIVE_PROFILE_LIST, {
    executionNodeId,
  })) as NativeProfileListResult;
  const matched = listed.profiles.find(
    (profile) =>
      profile.id === label && profile.runner === target.runner && profile.state === 'active',
  );
  if (matched) {
    if (
      effectiveTier !== undefined &&
      !privacyTierAllows(effectiveTier, nativeProfileScopeToPrivacyTier(matched.scope))
    ) {
      throw new Error(
        `Fallback native profile "${label}" scope "${matched.scope ?? 'personal'}" is not permitted for privacy tier "${effectiveTier}"`,
      );
    }
    return {
      executionNodeId,
      runner: matched.runner,
      profileId: matched.id,
      accountContextId: matched.accountContextId,
    };
  }
  // Legacy credential-home seats bind via `providerAccountLabel` without a `nativeProfile` ref.
  const seats = await hostListProviderSeats({ vars, provider: target.runner });
  const legacySeat = seats.find((seat) => seat.label === label && seat.kind === 'account');
  if (legacySeat) {
    if (
      effectiveTier !== undefined &&
      !privacyTierAllows(effectiveTier, nativeProfileScopeToPrivacyTier(legacySeat.scope))
    ) {
      throw new Error(
        `Fallback account "${label}" is not permitted for privacy tier "${effectiveTier}"`,
      );
    }
    return undefined;
  }
  throw new Error(`Fallback seat "${label}" is no longer active on ${executionNodeId}`);
}
