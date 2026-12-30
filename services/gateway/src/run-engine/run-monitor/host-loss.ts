// A native worker whose host stopped can still be resumed under its saved identity.
import type { Run } from '@farmslot/protocol';

import { currentMonitorContext, type MonitorLoopContext } from './loop-context.js';
import { recordOperatorWait } from './loop-signals.js';

/** How long a run nobody is asked about waits for its worker to be resumed after a host stop. */
export const HOST_LOSS_RESUME_GRACE_MS = 15 * 60_000;

export type HostLossOutcome = 'none' | 'held' | 'operator' | 'expired';

/**
 * Decide what a confirmed-gone worker's host stop means for its run. A blind trial, whose cards
 * nobody answers, is held on a visible wait until the grace window ends. Any other run goes to its
 * operator at once, whose card already holds it.
 */
export async function holdForHostLoss(ctx: MonitorLoopContext, run: Run): Promise<HostLossOutcome> {
  const context = currentMonitorContext(ctx);
  let stoppedAt: string | null;
  try {
    stoppedAt = await ctx.observeHostLoss(ctx.runId, context?.role, context?.id);
  } catch (error) {
    // The host answered a moment ago; an unanswered read proves nothing about the worker.
    console.warn(
      `[run-monitor] run ${ctx.runId.slice(0, 8)} — host stop could not be checked, rechecking: ${(error as Error).message}`,
    );
    return 'held';
  }
  if (!stoppedAt) {
    ctx.hostLossWait = undefined;
    return 'none';
  }
  if (!run.engineState?.evalExperiment?.blind) return 'operator';
  const now = Date.now();
  const resumeBy = Date.parse(stoppedAt) + HOST_LOSS_RESUME_GRACE_MS;
  if (!(now < resumeBy)) {
    ctx.hostLossWait = undefined;
    return 'expired';
  }
  // Time without a host is not the worker's: neither its timeout nor its inactivity runs.
  ctx.gateWait.ms += now - (ctx.hostLossPolledAt ?? now);
  ctx.hostLossPolledAt = now;
  ctx.state.operatorResumedAt = now;
  if (!ctx.hostLossWait) {
    const deadline = new Date(resumeBy).toISOString();
    console.log(
      `[run-monitor] run ${ctx.runId.slice(0, 8)} — native host stopped; awaiting resume until ${deadline}`,
    );
    ctx.hostLossWait = {
      who: 'operator',
      reason: `Native host stopped. Resume this run before ${deadline}, or it fails.`,
      since: stoppedAt,
      cause: 'native-host-stopped',
      resumeBy: deadline,
    };
  }
  recordOperatorWait(ctx, false);
  return 'held';
}
