// Applies the operator's answer on a provider fallback card.
import {
  Events,
  isTerminalRunStatus,
  Methods,
  type NativeProfileListResult,
  type NativeProfileReference,
  nativeProfileScopeToPrivacyTier,
  PipelineSteps,
  privacyTierAllows,
  type ProviderFallbackReceipt,
  type ProviderFallbackTarget,
  type Run,
  type RunDecision,
  type RunResolveDecisionParams,
} from '@farmslot/protocol';

import { loadSlotVars } from '../../core/config.js';
import { isLocal } from '../../core/locality.js';
import { pendingDecisionForRun } from '../../run-engine/decision-projection.js';
import { resolveDispatchBindingPrivacyTier } from '../../run-engine/dispatch-account-binding.js';
import { resolveEngineDecision } from '../../run-engine/engine-decisions.js';
import {
  bindReceiptDispatch,
  fallbackTargetForAction,
  PROVIDER_FALLBACK_DECISION,
  RETRY_PROVIDER_ACTION,
  saveFallbackReceipt,
} from '../../run-engine/provider-fallback.js';
import { resolveMonitorDecision } from '../../run-engine/run-monitor.js';
import { CANCEL_RUN_ACTION } from '../../run-engine/worker-left-running.js';
import { routeNativeExecution } from '../../runners/native/node.js';
import { hostListProviderSeats } from '../../runners/provider-account-host.js';
import { AMBIENT_ACCOUNT_LABEL } from '../../runners/provider-accounts.js';
import { normalizeRunner } from '../../runners/registry.js';
import { getRun, updateRun } from '../../runs/store.js';

import type { RunEmit } from './create-types.js';
import type { RunResolveDecisionDependencies } from './decision-types.js';
import { runCancel } from './lifecycle-control.js';
import { runReplayStep } from './replay-step.js';

function answerReceipt(
  card: RunDecision,
  params: RunResolveDecisionParams,
  outcome: ProviderFallbackReceipt['outcome'],
  emit: RunEmit,
): ProviderFallbackReceipt | undefined {
  const payload = card.payload?.kind === 'provider_fallback' ? card.payload : undefined;
  const receipt = getRun(params.runId)?.providerFallbacks?.find(
    ({ id }) => id === payload?.receiptId,
  );
  if (!receipt) return undefined;
  const target = fallbackTargetForAction(card, params.actionId);
  saveFallbackReceipt(
    params.runId,
    {
      ...receipt,
      outcome,
      decisionId: card.id,
      answer: {
        actionId: params.actionId,
        ...(card.resolvedByPrincipalId ? { principalId: card.resolvedByPrincipalId } : {}),
        at: card.resolvedAt ?? new Date().toISOString(),
        ...(target ? { target } : {}),
      },
    },
    emit,
  );
  return receipt;
}

/** Put a refused answer's card and receipt back, unless the run has moved on without them. */
function reopenCard(
  card: RunDecision,
  receipt: ProviderFallbackReceipt | undefined,
  runId: string,
  message: string,
  emit: RunEmit,
): void {
  const current = getRun(runId);
  if (
    !current ||
    isTerminalRunStatus(current.status) ||
    !current.decisions.some(({ id }) => id === card.id)
  )
    return;
  const reopened = { ...card, resolvedAt: undefined, resolvedAction: undefined };
  if (receipt) saveFallbackReceipt(runId, receipt, emit);
  const run = updateRun(runId, {
    error: `Provider switch was refused: ${message}`,
    decisions: current.decisions.map((entry) => (entry.id === card.id ? reopened : entry)),
  });
  emit(Events.RUN_DECISION_NEW, {
    runId,
    decision: pendingDecisionForRun(run, reopened),
    slotId: run.slotId,
  });
  emit(Events.RUN_UPDATED, { run });
}

async function resolveNativeFallbackProfile(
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

/**
 * True when this answer is handled here. The replay or cancel runs first: it fences the run,
 * so the step waiting on the card ends without settling anything.
 */
export function continueProviderFallbackDecision(
  card: RunDecision | undefined,
  params: RunResolveDecisionParams,
  emit: RunEmit,
  dependencies: RunResolveDecisionDependencies,
): boolean {
  if (card?.payload?.kind !== 'provider_fallback') return false;
  const target = fallbackTargetForAction(card, params.actionId);
  const dispatchCard = card.type === PROVIDER_FALLBACK_DECISION;
  if (!target && !dispatchCard) {
    // The monitor owns Continue and Abort on its own card.
    answerReceipt(card, params, 'declined', emit);
    return false;
  }
  const cancels = params.actionId === CANCEL_RUN_ACTION;
  if (!target && !cancels && params.actionId !== RETRY_PROVIDER_ACTION) return false;
  const receipt = answerReceipt(
    card,
    params,
    target ? 'approved' : cancels ? 'declined' : 'retried',
    emit,
  );
  const apply = async (): Promise<void> => {
    if (cancels) {
      await (dependencies.cancelRun ?? runCancel)({
        runId: params.runId,
        reason: 'Cancelled by the operator after its provider became unavailable',
      });
      return;
    }
    let replayHooks:
      | {
          providerAccountLabel: string | null;
          updateNativeProfile?: boolean;
          nativeProfile?: NativeProfileReference;
        }
      | undefined;
    if (target) {
      const latest = getRun(params.runId);
      if (latest) {
        const nextNativeProfile = await resolveNativeFallbackProfile(latest, target);
        replayHooks = {
          providerAccountLabel: target.accountLabel ?? null,
          ...(latest.transport === 'native'
            ? { updateNativeProfile: true, nativeProfile: nextNativeProfile }
            : {}),
        };
      }
    }
    const { run } = await (dependencies.replayStep ?? runReplayStep)(
      {
        runId: params.runId,
        stepName: PipelineSteps.DISPATCH,
        triggeredBy: 'operator',
        ...(target
          ? { runner: target.runner, ...(target.model ? { model: target.model } : {}) }
          : {}),
      },
      emit,
      replayHooks,
    );
    if (target && receipt)
      bindReceiptDispatch(params.runId, receipt.id, run.engineState?.generation ?? 0);
  };
  void apply()
    .then(() => {
      resolveEngineDecision(params.decisionId, params.actionId);
      resolveMonitorDecision(params.decisionId, params.actionId);
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        `[run] provider fallback answer on ${params.runId.slice(0, 8)} was refused: ${message}`,
      );
      reopenCard(card, receipt, params.runId, message, emit);
    });
  return true;
}
