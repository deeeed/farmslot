// Shared runtime state (broadcast hook, decision resolver registry) and step-progress helpers.
import { PipelineSteps, type Run } from '@farmslot/protocol';

import { loadSlotVars } from '../../core/config.js';
import { runnerSupportsTmuxNudgesForLaunch } from '../../runners/registry.js';
import { updateRunStep } from '../../runs/store.js';

import type { BroadcastFn } from './types.js';

let broadcastFn: BroadcastFn = () => {};

export function initRunMonitor(broadcast: BroadcastFn): void {
  broadcastFn = broadcast;
}

export function broadcastMonitorEvent(event: string, payload: unknown): void {
  broadcastFn(event, payload);
}

/**
 * Clients see structured runner progress at minute resolution, so announce a
 * persisted progress time only when it moves into a later minute.
 */
export function structuredProgressMovedMinute(previous: string | undefined, next: string): boolean {
  const minute = (iso: string | undefined) => (iso ? Math.floor(Date.parse(iso) / 60_000) : NaN);
  return !(minute(next) <= minute(previous));
}

/**
 * The monitor step's last progress is the worker's structured progress, from
 * this attempt only: a timestamp restored from before a re-entry is not. Minute
 * precision against the step's own value, so a re-entered step takes the first
 * real event and a busy worker writes at most once a minute.
 */
export function mirrorMonitorStepProgress(run: Run, structuredProgressAt: string): void {
  const step = run.steps.find((candidate) => candidate.name === PipelineSteps.MONITOR);
  if (step?.status !== 'running') return;
  if (step.startedAt && structuredProgressAt < step.startedAt) return;
  if (!structuredProgressMovedMinute(step.lastProgressAt, structuredProgressAt)) return;
  updateRunStep(run.id, PipelineSteps.MONITOR, { lastProgressAt: structuredProgressAt });
}

// Decision wait — blocked monitors await decision resolution
const decisionResolvers = new Map<string, (actionId: string) => void>();

export function registerDecisionResolver(
  decisionId: string,
  resolve: (actionId: string) => void,
): void {
  decisionResolvers.set(decisionId, resolve);
}

export function deleteDecisionResolver(decisionId: string): void {
  decisionResolvers.delete(decisionId);
}

export function resolveMonitorDecision(decisionId: string, actionId: string): void {
  const resolver = decisionResolvers.get(decisionId);
  if (resolver) {
    resolver(actionId);
    decisionResolvers.delete(decisionId);
  }
}

export function launchCommandForRun(run: Run): unknown {
  return run.steps.find((step) => step.name === PipelineSteps.DISPATCH)?.outputs?.launchCommand;
}

export async function workerNudgesSupported(run: Run, slotId: string): Promise<boolean> {
  const launchCommand = launchCommandForRun(run);
  return (
    run.transport === 'native' ||
    runnerSupportsTmuxNudgesForLaunch(
      run.metrics.runner,
      launchCommand,
      typeof launchCommand === 'string' && launchCommand.trim()
        ? await loadSlotVars(slotId)
        : undefined,
    )
  );
}
