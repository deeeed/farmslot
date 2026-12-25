// Moves an autonomous native worker whose account ran out of quota to another one of its runner.
import { createHash } from 'node:crypto';

import {
  type NativeWorkerAccountSwitch,
  type NativeWorkerSessionBinding,
  type PrivacyTier,
  type ProviderFallbackTarget,
  type Run,
} from '@farmslot/protocol';

import { resolveNativeContext } from '../../agents/native-context.js';
import { loadSlotVars } from '../../core/config.js';
import { inspectNativeWorkerProfile } from '../../runners/native/worker-profile.js';
import { resumeNativeWorker } from '../../runners/native/worker-recovery.js';
import { normalizeRunner } from '../../runners/registry.js';
import type { RunnerQuotaExhaustedError } from '../../runners/runner-execution-error.js';
import { markSeatExhausted } from '../../runners/runner-seats.js';
import { getRun } from '../../runs/store.js';
import { resolveNativeFallbackProfile } from '../native-fallback-profile.js';
import {
  type ProviderFallbackOffer,
  resolveAutoFailover,
  saveFallbackReceipt,
} from '../provider-fallback.js';

import type { MonitorLoopContext } from './loop-context.js';
import { workerSeatLabel } from './native-quota.js';
import { broadcastMonitorEvent } from './runtime.js';

/** Runners whose saved conversation the node can move between account directories. */
const SWITCHABLE_RUNNERS = new Set(['claude', 'codex']);

interface SwitchableWorker {
  run: Run;
  runner: string;
  binding: NativeWorkerSessionBinding;
}

function log(runId: string, message: string): void {
  console.log(`[account-failover] run ${runId.slice(0, 8)} — ${message}`);
}

/** The monitored worker as recorded now, not as the loop last saw it. */
function monitoredWorker(ctx: MonitorLoopContext) {
  const run = getRun(ctx.runId);
  const context = run?.agentContexts?.find(({ id }) => id === ctx.monitorContext?.id);
  return { run, context, binding: run && resolveNativeContext(run, context)?.binding };
}

/** The worker, when the run's policy lets it change account without asking. */
async function switchableWorker(ctx: MonitorLoopContext): Promise<SwitchableWorker | undefined> {
  const { run, context, binding } = monitoredWorker(ctx);
  const runner = normalizeRunner(context?.runner);
  if (
    !run ||
    !binding ||
    run.transport !== 'native' ||
    run.mode !== 'autonomous' ||
    !SWITCHABLE_RUNNERS.has(runner) ||
    (await resolveAutoFailover(run)) !== 'same-runner-only'
  )
    return undefined;
  return { run, runner, binding };
}

/** Whether a switch was recorded for this worker and has not been confirmed. */
export function hasPendingAccountSwitch(ctx: MonitorLoopContext): boolean {
  return Boolean(monitoredWorker(ctx).binding?.recovery?.accountSwitch);
}

/** The seat the monitored worker runs on, whatever the run itself was configured with. */
export function monitoredSeatLabel(ctx: MonitorLoopContext): string | undefined {
  const { binding } = monitoredWorker(ctx);
  return binding && workerSeatLabel(binding);
}

/** Fence the spent seat, so neither this run's candidates nor the next dispatch picks it. */
export async function fenceExhaustedAccount(ctx: MonitorLoopContext): Promise<void> {
  const runner = monitoredWorker(ctx).context?.runner;
  const label = monitoredSeatLabel(ctx);
  if (!label || !runner) return;
  await markSeatExhausted({
    vars: await loadSlotVars(ctx.slotId),
    label,
    provider: normalizeRunner(runner),
  });
}

/** Ranked targets of the worker's own runner and scope. Privacy tiers already filtered them. */
export function sameAccountScopeTargets(
  offer: ProviderFallbackOffer,
  runner: string,
): ProviderFallbackTarget[] {
  const scope = offer.payload.requested.profileScope ?? 'personal';
  return offer.payload.targets.filter(
    (target) =>
      target.runner === runner &&
      Boolean(target.accountLabel) &&
      (target.profileScope ?? 'personal') === scope,
  );
}

/** The first target that is a registered profile, still in scope and signed in on its node. */
async function selectAccount(
  { run, runner, binding }: SwitchableWorker,
  offer: ProviderFallbackOffer,
): Promise<{ target: ProviderFallbackTarget; accountSwitch: NativeWorkerAccountSwitch } | null> {
  const { privacy, requested } = offer.payload;
  const privacyTier: PrivacyTier | null =
    privacy.run ?? privacy.project ?? privacy.requestedProvider;
  if (!privacyTier) return null;
  const scope = requested.profileScope ?? 'personal';
  for (const target of sameAccountScopeTargets(offer, runner)) {
    try {
      const profile = await resolveNativeFallbackProfile(run, target);
      if (!profile) continue;
      const inspected = await inspectNativeWorkerProfile(binding.ownerPrincipalId, profile);
      if ((inspected.scope ?? 'personal') !== scope) continue;
      const { receiptId } = offer.payload;
      return { target, accountSwitch: { profile, scope, privacyTier, receiptId } };
    } catch (error) {
      // A seat that is signed out or gone is skipped; with none left the operator is asked.
      log(run.id, `account "${target.accountLabel}" is not usable: ${(error as Error).message}`);
    }
  }
  return null;
}

async function resumeOnAccount(
  ctx: MonitorLoopContext,
  commandId: string,
  failedCommandId: string,
  accountSwitch: NativeWorkerAccountSwitch,
): Promise<boolean> {
  try {
    await resumeNativeWorker(ctx.runId, {
      purpose: 'account-switch',
      commandId,
      failedCommandId,
      accountSwitch,
      signal: ctx.signal,
      assertCurrent: () => {
        ctx.signal.throwIfAborted();
        if ((getRun(ctx.runId)?.engineState?.generation ?? 0) !== ctx.generation)
          throw new Error('The run moved on during its account switch');
      },
    });
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    log(ctx.runId, `account switch failed, asking the operator: ${(error as Error).message}`);
    return false;
  }
  // The worker was idle because of its account; its stall clock starts again now.
  ctx.state.operatorResumedAt = Date.now();
  log(ctx.runId, `worker continues on account "${accountSwitch.profile.profileId}"`);
  return true;
}

/** Finish a switch that a restart or lost reply interrupted. False leaves it to the operator. */
export async function finishPendingAccountSwitch(ctx: MonitorLoopContext): Promise<boolean> {
  const worker = await switchableWorker(ctx);
  const recovery = worker?.binding.recovery;
  if (!recovery?.accountSwitch) return false;
  if (!(await resumeOnAccount(ctx, recovery.commandId, '', recovery.accountSwitch))) return false;
  const { profile, receiptId } = recovery.accountSwitch;
  const target = getRun(ctx.runId)
    ?.providerFallbacks?.find(({ id }) => id === receiptId)
    ?.candidates.find(({ accountLabel }) => accountLabel === profile.profileId);
  if (target) recordSwitch(ctx.runId, receiptId, target);
  return true;
}

function recordSwitch(runId: string, receiptId: string, target: ProviderFallbackTarget): void {
  const run = getRun(runId);
  const receipt = run?.providerFallbacks?.find(({ id }) => id === receiptId);
  if (!receipt) return;
  // The conversation keeps its own model, not the target runner's default one.
  const used = { ...target, model: run?.metrics.model ?? target.model };
  saveFallbackReceipt(
    runId,
    {
      ...receipt,
      outcome: 'auto_switched',
      answer: { actionId: target.id, at: new Date().toISOString(), target: used },
    },
    broadcastMonitorEvent,
  );
}

/** True once the worker continues on another account; false means the operator must choose. */
export async function switchExhaustedAccount(
  ctx: MonitorLoopContext,
  failure: RunnerQuotaExhaustedError,
  offer: ProviderFallbackOffer,
): Promise<boolean> {
  const worker = await switchableWorker(ctx);
  if (!worker) return false;
  const selected = await selectAccount(worker, offer);
  if (!selected) {
    log(ctx.runId, 'no other signed-in account of the same runner and scope; asking the operator');
    return false;
  }
  // The same failure always maps to the same command, so a repeat cannot continue the task twice.
  const commandId = createHash('sha256')
    .update(JSON.stringify([ctx.runId, worker.binding.leaseId, failure.commandId]))
    .digest('hex');
  if (!(await resumeOnAccount(ctx, commandId, failure.commandId, selected.accountSwitch)))
    return false;
  recordSwitch(ctx.runId, offer.payload.receiptId, selected.target);
  return true;
}
