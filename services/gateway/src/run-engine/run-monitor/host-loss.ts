// A native worker whose host stopped can still be resumed under its saved identity.
import type { Run } from '@farmslot/protocol';

import { currentMonitorContext, type MonitorLoopContext } from './loop-context.js';
import { recordOperatorWait } from './loop-signals.js';
import type { NativeHostLoss } from './liveness.js';

/** How long a run nobody is asked about waits for its worker to be resumed after a host stop. */
export const HOST_LOSS_RESUME_GRACE_MS = 15 * 60_000;

export const HOST_LOSS_EXPIRED = `Blind trial worker was not resumed within ${HOST_LOSS_RESUME_GRACE_MS / 60_000} minutes of its native host stopping`;

export type HostLossOutcome = 'none' | 'held' | 'operator' | 'expired';

/** Whether the run's resume window has closed, whatever its worker's state is by now. */
export function hostLossResumeExpired(ctx: MonitorLoopContext): boolean {
  const resumeBy = ctx.hostLossWait?.resumeBy;
  return Boolean(resumeBy) && !(Date.now() < Date.parse(resumeBy!));
}

/** Time without a host is not the worker's: neither its timeout nor its inactivity runs. */
function excludeHostlessTime(ctx: MonitorLoopContext): void {
  const now = Date.now();
  ctx.gateWait.ms += now - (ctx.hostLossPolledAt ?? now);
  ctx.hostLossPolledAt = now;
  ctx.state.operatorResumedAt = now;
}

/**
 * Decide what a confirmed-gone worker's host stop means for its run. A blind trial, whose cards
 * nobody answers, is held on a visible wait until the grace window ends. Any other run goes to its
 * operator at once, whose card already holds it.
 */
export async function holdForHostLoss(ctx: MonitorLoopContext, run: Run): Promise<HostLossOutcome> {
  const context = currentMonitorContext(ctx);
  let loss: NativeHostLoss;
  try {
    loss = await ctx.observeHostLoss(ctx.runId, context?.role, context?.id);
  } catch (error) {
    // The host answered a moment ago; an unanswered read proves nothing about the worker.
    console.warn(
      `[run-monitor] run ${ctx.runId.slice(0, 8)} — host stop could not be checked, rechecking: ${(error as Error).message}`,
    );
    return hostLossResumeExpired(ctx) ? 'expired' : 'held';
  }
  // Resumed since the probe that found it gone: the next poll watches it again.
  if (loss === 'alive') return 'held';
  if (!loss) {
    ctx.hostLossWait = undefined;
    return 'none';
  }
  if (!run.engineState?.evalExperiment?.blind) return 'operator';
  const resumeBy = new Date(Date.parse(loss.stoppedAt) + HOST_LOSS_RESUME_GRACE_MS).toISOString();
  if (ctx.hostLossWait?.resumeBy !== resumeBy) {
    console.log(
      `[run-monitor] run ${ctx.runId.slice(0, 8)} — native host stopped; awaiting resume until ${resumeBy}`,
    );
    ctx.hostLossWait = {
      who: 'operator',
      reason: `Native host stopped. Resume this run before ${resumeBy}, or it fails.`,
      since: loss.stoppedAt,
      cause: 'native-host-stopped',
      resumeBy,
    };
  }
  if (hostLossResumeExpired(ctx)) return 'expired';
  excludeHostlessTime(ctx);
  recordOperatorWait(ctx, false);
  return 'held';
}

/**
 * The end of a resume window whose worker cannot be observed. The run fails without a claim that
 * the worker stopped: its slot is released only once that is confirmed.
 */
export function unobservedHostLossExpiry(ctx: MonitorLoopContext): string | null {
  if (!ctx.hostLossWait) return null;
  if (hostLossResumeExpired(ctx)) return `${HOST_LOSS_EXPIRED}; its present state is unconfirmed`;
  excludeHostlessTime(ctx);
  return null;
}
