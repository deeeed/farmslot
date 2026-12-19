import { createHash } from 'node:crypto';

import type { EvalBlindTrial, Run } from '@farmslot/protocol';

import type { RawProjectJson } from '../core/config.js';

/** Legacy and proof trials keep their capsule policy across retries. */
export function usesEvalTrialCapsule(trial: EvalBlindTrial | undefined): boolean {
  return !!trial && trial.executionPolicy !== 'normal-slot';
}

/**
 * Legacy capsule trials launch their worker under macOS Seatbelt. Proof trials keep the capsule's
 * Git, credential and environment boundary but launch unsandboxed: Seatbelt broke ordinary
 * validation tools, and post-run checks verify the frozen implementation instead.
 */
export function usesBlindSeatbelt(trial: EvalBlindTrial | undefined): boolean {
  return usesEvalTrialCapsule(trial) && !trial?.proof;
}

/** A run whose slot Git is isolated by a trial capsule until its restore. */
export function runUsesEvalTrialCapsule(run: Pick<Run, 'engineState'>): boolean {
  return usesEvalTrialCapsule(run.engineState?.evalExperiment?.blind);
}

/**
 * Whether the slot has a browser resource the gateway starts for a capsule
 * trial. Its worker is pointed at the capsule CDP port, so that is where its
 * browser must run. A resource whose own provider launches and adopts its
 * browser sets `blindTrialBrowser: false` and keeps that port to itself.
 */
export function usesBlindTrialBrowser(
  projectJson: RawProjectJson,
  slotResources: Record<string, unknown> | undefined,
): boolean {
  return Object.entries(projectJson.resources ?? {}).some(
    ([id, def]) =>
      def.type === 'browser' &&
      def.blindTrialBrowser !== false &&
      Object.hasOwn(slotResources ?? {}, id),
  );
}

/**
 * Whether the worker is pointed at the capsule's CDP port. Seatbelt denies the slot's own port, so
 * a sandboxed worker always is. An unsandboxed proof worker reaches the slot browser, so it is only
 * when the gateway starts a trial browser there; otherwise nothing would listen on that port.
 */
export function usesTrialCdpPort(
  trial: EvalBlindTrial,
  projectJson: RawProjectJson,
  slotResources: Record<string, unknown> | undefined,
): boolean {
  return usesBlindSeatbelt(trial) || usesBlindTrialBrowser(projectJson, slotResources);
}

/**
 * The family id a worker may see. An eval trial's operator family id can name
 * its source PR or repository, so the worker gets an opaque id derived from the
 * experiment id instead; the real family stays gateway- and evaluator-side.
 */
export function workerFamilyId(run: Pick<Run, 'familyId' | 'engineState'>): string {
  const experiment = run.engineState?.evalExperiment;
  if (!experiment) return run.familyId;
  const digest = createHash('sha256')
    .update(`eval-worker-family:${experiment.experimentId}`)
    .digest('hex');
  return `eval-family-${digest.slice(0, 16)}`;
}
