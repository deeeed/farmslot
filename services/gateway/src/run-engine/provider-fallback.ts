/**
 * Operator-approved fallback to another provider.
 *
 * When the configured provider is exhausted or down, this builds the targets the run's
 * privacy tier allows and records the offer on the run. It never dispatches: only an
 * operator's answer on the card does (`methods/run/decision-provider-fallback.ts`), or the
 * run's `autoFailover` policy between a native worker's turns (`run-monitor/account-failover.ts`).
 */
import { randomUUID } from 'node:crypto';

import {
  type AutoFailoverPolicy,
  canonicalAccountIdentities,
  type DecisionAction,
  Events,
  type NativeProfileScope,
  parseAutoFailover,
  parsePrivacyTier,
  type PrivacyTierCheck,
  type ProviderFallbackCause,
  type ProviderFallbackDecisionPayload,
  type ProviderFallbackReceipt,
  type ProviderFallbackTarget,
  type Run,
  type RunDecision,
  type RunProviderFallbackPayload,
} from '@farmslot/protocol';

import { loadProjectVars, loadSlotVars, type SlotVars } from '../core/config.js';
import { GatewayMethodError } from '../core/method-error.js';
import { readPrivatePiProviders } from '../runners/local-provider-routes.js';
import {
  hostListProviderSeats,
  hostResolveProviderAccount,
} from '../runners/provider-account-host.js';
import {
  dispatchProvider,
  fallbackRefusal,
  resolvePrivacyTier,
  selectProviderFallbacks,
} from '../runners/provider-account-select.js';
import { AMBIENT_ACCOUNT_LABEL } from '../runners/provider-accounts.js';
import { collectProviderFallbackCandidates } from '../runners/provider-fallback-candidates.js';
import { normalizeRunner } from '../runners/registry.js';
import { getRunnerStatusProvider } from '../runners/status-provider.js';
import { getRun, updateRun } from '../runs/store.js';

import * as methodPorts from './method-ports.js';

export const PROVIDER_FALLBACK_REASON = 'provider_fallback';
export const PROVIDER_FALLBACK_DECISION = `engine_${PROVIDER_FALLBACK_REASON}` as const;
export const RETRY_PROVIDER_ACTION = 'retry-provider';

type Emit = (event: string, payload: unknown) => void;

export interface ProviderFallbackOffer {
  actions: DecisionAction[];
  payload: ProviderFallbackDecisionPayload;
}

interface AuthoritativeSourceSeat {
  label: string | null;
  scope?: NativeProfileScope;
  verified: boolean;
  reason?: string;
}

async function resolveAuthoritativeSourceSeat(
  run: Run,
  vars: SlotVars,
  runner: string,
  workerLabel?: string,
): Promise<AuthoritativeSourceSeat> {
  const pinnedOrRecorded =
    workerLabel ||
    run.nativeProfile?.profileId?.trim() ||
    run.metrics.providerAccountLabel?.trim() ||
    null;
  if (!pinnedOrRecorded && !getRunnerStatusProvider(runner)?.supportsAccountBinding) {
    return { label: null, verified: true };
  }
  let resolvedLabel = pinnedOrRecorded;
  try {
    if (!resolvedLabel) {
      resolvedLabel = (
        await hostResolveProviderAccount({
          vars,
          slotId: vars.slotId,
          provider: runner,
        })
      ).label;
    }
    if (!resolvedLabel || resolvedLabel === AMBIENT_ACCOUNT_LABEL) {
      return { label: AMBIENT_ACCOUNT_LABEL, verified: true };
    }
    const seats = await hostListProviderSeats({ vars, provider: runner });
    const matched = seats.find((seat) => seat.label === resolvedLabel);
    if (!matched) {
      return {
        label: resolvedLabel,
        verified: false,
        reason: `source seat "${resolvedLabel}" could not be verified on ${vars.machine}`,
      };
    }
    return { label: resolvedLabel, scope: matched.scope, verified: true };
  } catch (error) {
    // Expected host/binding lookup failure: log only a bounded category (never raw host stdout/stderr).
    const category = error instanceof Error && error.name ? error.name : 'LookupError';
    console.warn(
      `[provider-fallback] source seat lookup failed on ${vars.machine} (${runner}): ${category}`,
    );
    return {
      label: resolvedLabel,
      verified: false,
      reason: `source seat lookup failed on ${vars.machine}`,
    };
  }
}

function requestedProvider(
  run: Run,
  machineSnapshot?: import('@farmslot/protocol').MachineProviderAccountsSnapshot,
  authoritativeSeat?: AuthoritativeSourceSeat,
): ProviderFallbackReceipt['requested'] {
  const runner = normalizeRunner(run.metrics.runner);
  const model = run.metrics.model ?? null;
  const unverifiedWithoutLabel = authoritativeSeat?.verified === false && !authoritativeSeat.label;
  const accountLabel = unverifiedWithoutLabel
    ? null
    : (authoritativeSeat?.label ??
      run.nativeProfile?.profileId?.trim() ??
      run.metrics.providerAccountLabel?.trim() ??
      null);
  const runnerRow = machineSnapshot?.runners.find((entry) => entry.runner === runner);
  const matchedSeat = unverifiedWithoutLabel
    ? undefined
    : accountLabel
      ? runnerRow?.seats?.find((entry) => entry.seat?.profile === accountLabel)
      : runnerRow?.seats?.find((entry) => entry.seat?.active);
  // Never attribute an explicit or unverified seat to the host ambient seat when absent from snapshot.
  const usage = unverifiedWithoutLabel
    ? undefined
    : accountLabel
      ? matchedSeat
      : (matchedSeat ?? runnerRow?.usage);
  const profileScope = authoritativeSeat ? authoritativeSeat.scope : matchedSeat?.seat?.scope;
  const identities = new Set<string>();
  if (usage?.accountIdentity) identities.add(usage.accountIdentity.trim().toLowerCase());
  for (const key of canonicalAccountIdentities(runner, { email: usage?.accountEmail })) {
    identities.add(key);
  }
  const effectiveLabel = unverifiedWithoutLabel
    ? null
    : (accountLabel ?? matchedSeat?.seat?.profile ?? runnerRow?.activeLabel ?? null);
  return {
    runner,
    model,
    provider: dispatchProvider(runner, model, profileScope).provider,
    ...(effectiveLabel ? { accountLabel: effectiveLabel } : {}),
    ...(identities.size ? { accountIdentities: [...identities] } : {}),
    ...(profileScope ? { profileScope } : {}),
  };
}

/** The tiers as they are now, and the node's self-hosted providers with a private address. */
async function checkPrivacy(
  run: Run,
  requested: ProviderFallbackReceipt['requested'],
  vars: SlotVars,
): Promise<{ privacy: PrivacyTierCheck; privateProviders: ReadonlySet<string> }> {
  const project = await loadProjectVars(run.project);
  return {
    privacy: resolvePrivacyTier({
      run: run.privacyTier,
      project: parsePrivacyTier(project.projectJson.privacy_tier, `${run.project}: privacy_tier`),
      requested,
    }),
    privateProviders: await readPrivatePiProviders(vars, project, run),
  };
}

/** The run's own policy, else its project's. Absent on both, the operator is asked. */
export async function resolveAutoFailover(
  run: Pick<Run, 'autoFailover' | 'project'>,
): Promise<AutoFailoverPolicy> {
  if (run.autoFailover) return run.autoFailover;
  const { projectJson } = await loadProjectVars(run.project);
  return parseAutoFailover(projectJson.auto_failover, `${run.project}: auto_failover`) ?? 'ask';
}

/** Write a receipt onto the run, replacing the one with its id, and publish it. */
export function saveFallbackReceipt(
  runId: string,
  receipt: ProviderFallbackReceipt,
  emit: Emit,
): void {
  const others = (getRun(runId)?.providerFallbacks ?? []).filter(({ id }) => id !== receipt.id);
  const run = updateRun(runId, { providerFallbacks: [...others, receipt] });
  const event: RunProviderFallbackPayload = { runId, receipt };
  emit(Events.RUN_PROVIDER_FALLBACK, event);
  emit(Events.RUN_UPDATED, { run });
}

function resetCountdown(resetsAt: string, nowMs: number): string {
  const minutes = Math.round((Date.parse(resetsAt) - nowMs) / 60_000);
  if (minutes <= 0) return 'resets now';
  const [days, hours] = [Math.floor(minutes / 1440), Math.floor((minutes % 1440) / 60)];
  if (days) return `resets in ${days}d ${hours}h`;
  return hours ? `resets in ${hours}h ${minutes % 60}m` : `resets in ${minutes}m`;
}

export function describeFallbackTarget(target: ProviderFallbackTarget, nowMs: number): string {
  if (target.tier !== 'personal') return `${target.tier} provider, no subscription quota`;
  const seat = target.accountLabel ? `seat ${target.accountLabel}` : 'current seat';
  const remaining = target.quota?.remainingPercent;
  if (remaining === null || remaining === undefined) return `${seat}, quota not reported`;
  const reset = target.quota?.resetsAt ? `, ${resetCountdown(target.quota.resetsAt, nowMs)}` : '';
  return `${seat}, ${Math.round(remaining)}% left${reset}`;
}

function fallbackActions(
  targets: readonly ProviderFallbackTarget[],
  nowMs: number,
): DecisionAction[] {
  return targets.map((target) => ({
    id: target.id,
    label: `Use ${target.model ?? target.runner}${target.tier === 'local' ? ' (local)' : ''}`,
    style: 'secondary' as const,
    description: `${target.runner} · ${describeFallbackTarget(target, nowMs)}`,
  }));
}

/** Tie an approval to the generation its replay started, so no later dispatch claims it. */
export function bindReceiptDispatch(runId: string, receiptId: string, generation: number): void {
  const receipts = getRun(runId)?.providerFallbacks ?? [];
  updateRun(runId, {
    providerFallbacks: receipts.map((receipt) =>
      receipt.id === receiptId ? { ...receipt, dispatchGeneration: generation } : receipt,
    ),
  });
}

/**
 * Work out and record what the operator may switch to. Null when nothing is allowed; the
 * receipt then says why. Eval trials and workspace reviews keep their provider by design.
 */
export async function offerProviderFallback(
  input: {
    runId: string;
    step: string;
    cause: ProviderFallbackCause;
    detail: string;
    /** The seat the failed worker itself runs on, when known; it can differ from the run's. */
    workerLabel?: string;
  },
  emit: Emit,
): Promise<ProviderFallbackOffer | null> {
  const run = getRun(input.runId);
  if (!run?.slotId || run.engineState?.evalExperiment || run.reviewWorkspaceTarget) return null;
  if ((await resolveAutoFailover(run)) === 'off') return null;
  const generation = run.engineState?.generation ?? 0;
  const vars = await loadSlotVars(run.slotId);
  const { machine } = vars;
  const snapshot = await methodPorts.providerAccountsSnapshot({
    machines: [machine],
    forceRefresh: true,
  });
  const machineSnapshot = snapshot.machines.find((entry) => entry.machine === machine);
  const runner = normalizeRunner(run.metrics.runner);
  const authoritativeSeat = await resolveAuthoritativeSourceSeat(
    run,
    vars,
    runner,
    input.workerLabel,
  );
  const requested = requestedProvider(run, machineSnapshot, authoritativeSeat);
  if (!authoritativeSeat.verified) {
    const project = await loadProjectVars(run.project);
    const projectTier = parsePrivacyTier(
      project.projectJson.privacy_tier,
      `${run.project}: privacy_tier`,
    );
    const unverifiedPrivacy: PrivacyTierCheck = {
      run: run.privacyTier ?? null,
      project: projectTier ?? null,
      requestedProvider: null,
      outcome: run.privacyTier || projectTier ? 'resolved' : 'unknown',
    };
    if ((getRun(input.runId)?.engineState?.generation ?? 0) !== generation) return null;
    saveFallbackReceipt(
      input.runId,
      {
        id: randomUUID(),
        createdAt: new Date().toISOString(),
        step: input.step,
        cause: input.cause,
        detail: `${input.detail} (${authoritativeSeat.reason ?? `source seat "${authoritativeSeat.label ?? 'default'}" could not be verified on ${machine}`})`,
        requested,
        privacy: unverifiedPrivacy,
        candidates: [],
        refused: [],
        outcome: 'no_target',
      },
      emit,
    );
    return null;
  }
  const { privacy, privateProviders } = await checkPrivacy(run, requested, vars);
  const { allowed, refused } = selectProviderFallbacks({
    privacy,
    requested,
    candidates: collectProviderFallbackCandidates({
      machine,
      transport: run.transport ?? 'tmux',
      snapshot: machineSnapshot,
    }),
    privateProviders,
  });
  // The probe can take seconds; a run the operator moved meanwhile gets no card from here.
  if ((getRun(input.runId)?.engineState?.generation ?? 0) !== generation) return null;
  const receipt: ProviderFallbackReceipt = {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    step: input.step,
    cause: input.cause,
    detail: input.detail,
    requested,
    privacy,
    candidates: allowed,
    refused,
    outcome: allowed.length ? 'pending' : 'no_target',
  };
  saveFallbackReceipt(input.runId, receipt, emit);
  if (!allowed.length) return null;
  return {
    actions: fallbackActions(allowed, Date.now()),
    payload: {
      kind: 'provider_fallback',
      receiptId: receipt.id,
      requested,
      cause: input.cause,
      privacy,
      targets: allowed,
    },
  };
}

/**
 * A broken offer must not hide the provider failure that led here: the caller still reports
 * that failure, so the run ends or waits exactly as it would with no fallback.
 */
export async function tryOfferProviderFallback(
  input: Parameters<typeof offerProviderFallback>[0],
  emit: Emit,
): Promise<ProviderFallbackOffer | null> {
  try {
    return await offerProviderFallback(input, emit);
  } catch (error) {
    console.error(
      `[provider-fallback] run ${input.runId.slice(0, 8)}: could not build fallback targets: ${(error as Error).message}`,
    );
    return null;
  }
}

/** The fallback target a card action names, if it names one. */
export function fallbackTargetForAction(
  decision: Pick<RunDecision, 'payload'> | undefined,
  actionId: string,
): ProviderFallbackTarget | undefined {
  return decision?.payload?.kind === 'provider_fallback'
    ? decision.payload.targets.find((target) => target.id === actionId)
    : undefined;
}

/** Re-check an approved target against the tiers as they are now, before anything commits. */
export async function assertFallbackStillAllowed(
  run: Run,
  decision: Pick<RunDecision, 'payload'>,
  actionId: string,
): Promise<void> {
  const target = fallbackTargetForAction(decision, actionId);
  if (!target || !run.slotId || decision.payload?.kind !== 'provider_fallback') return;
  const vars = await loadSlotVars(run.slotId);
  const { privacy, privateProviders } = await checkPrivacy(run, decision.payload.requested, vars);
  const refusal = fallbackRefusal(privacy, target, privateProviders);
  if (!refusal) return;
  throw new GatewayMethodError(
    'INVALID_STATE',
    refusal === 'privacy_tier'
      ? `The privacy tier no longer allows ${target.provider} for this run. Choose another target or cancel.`
      : `${target.provider} on ${vars.machine} has no verified private address now. Choose another target or cancel.`,
  );
}
