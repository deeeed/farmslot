import timers from 'node:timers/promises';

import { isTerminalRunStatus } from '@farmslot/protocol';

import { loadProjectVars, loadSlotVars } from '../core/config.js';
import { runtimeBootTimeoutMs } from '../core/project-timeouts.js';
import { hasSupersededSlotCleanup, readSlotRow, updateSlotStatusIf } from '../core/state.js';
import { isBlindReviewRun } from '../evals/trial-policy.js';
import { getRuntimeCapabilityRegistry } from '../methods/runtime-capabilities.js';
import { acquireHostHeavyPermit } from '../methods/slot/host-heavy-gate.js';
import { getRun, updateRunStep } from '../runs/store.js';
import { withSlotSources } from '../sources/runtime.js';

import {
  executeResourceControl,
  getActiveResource,
  probeResourceStatus,
  resolveSlotResources,
} from './resource-manager.js';
import { probeResourceProcess } from './resource-process.js';

const HEALTH_POLL_MS = 2_000;
const OWNER_POLL_MS = 1_000;

/** The fresh-launch boundary, independent of the prepare profile's health phase. */
export async function ensureRunRuntimeReady(
  slotId: string,
  runId: string,
  beforeBoot: () => Promise<void>,
  assertCurrent?: () => void,
  options: { pollMs?: number; step?: (name: string, detail: string) => void } = {},
): Promise<void> {
  return withSlotSources(slotId, async () => {
    const initial = await readSlotRow(slotId);
    const ownsLaunch = (row: Readonly<Record<string, unknown>> | null) => {
      const run = getRun(runId);
      return Boolean(
        run &&
        !isTerminalRunStatus(run.status) &&
        run.status !== 'blocked' &&
        run.slotId === slotId &&
        row &&
        row.current_run_id === runId &&
        row.slot_epoch === initial?.slot_epoch &&
        (!row.handoff_run_id || row.handoff_run_id === runId) &&
        !row.workspace_recovery &&
        row.phase !== 'releasing',
      );
    };
    const assertOwner = async () => {
      assertCurrent?.();
      let row = await readSlotRow(slotId);
      if (ownsLaunch(row) && hasSupersededSlotCleanup(row)) {
        const cleanupRunId = row?.cleanup_run_id;
        // Old claims could leave a predecessor's inactive pointer behind. Clear
        // only that exact pointer under the current launch's owner/epoch fence.
        await updateSlotStatusIf(
          slotId,
          (current) =>
            ownsLaunch(current) &&
            current.cleanup_run_id === cleanupRunId &&
            hasSupersededSlotCleanup(current),
          { cleanup_run_id: null },
        );
        row = await readSlotRow(slotId);
      }
      if (!ownsLaunch(row) || row?.cleanup_run_id)
        throw new Error(`Runtime readiness refused for ${slotId}: run or slot ownership changed`);
      assertCurrent?.();
    };
    await assertOwner();
    // A blind reviewer only reads code, so its trial needs no server, browser or device.
    const run = getRun(runId);
    if (run && isBlindReviewRun(run)) return;
    const vars = await loadSlotVars(slotId);
    const project = await loadProjectVars(vars.projectName);
    const bootTimeoutMs = runtimeBootTimeoutMs(project.projectJson);
    const resources = (await resolveSlotResources(slotId))
      .filter(
        ({ definition: def }) =>
          def.controllable &&
          def.hooks?.health &&
          def.hooks.boot &&
          ['dev-server', 'browser', 'device'].includes(def.type),
      )
      .sort(
        (a, b) =>
          Number(b.definition.type === 'dev-server') - Number(a.definition.type === 'dev-server'),
      );
    // A boot can take its whole launch budget, so name it on the run's active
    // step as the launch preflight does, and put the step's detail back after.
    const steps = getRun(runId)?.steps ?? [];
    const step =
      steps.find((entry) => entry.status === 'running') ??
      steps.find((entry) => entry.name === 'dispatch');
    const stepDetail = step?.detail;
    let shownDetail = stepDetail;
    const showDetail = (detail: string | undefined) => {
      if (!step || detail === shownDetail) return;
      shownDetail = detail;
      updateRunStep(runId, step.name, { detail });
    };
    // Taken once something has to boot, and held until everything this launch needs is healthy.
    let releasePermit: (() => void) | undefined;
    const admitBoot = async () => {
      let waited = false;
      const onStep = (detail: string) => {
        waited = true;
        showDetail(detail);
        options.step?.('host-permit', detail);
      };
      releasePermit ??= await whileOwned(assertOwner, (signal) =>
        acquireHostHeavyPermit({ vars, phase: 'runtime boot', signal, onStep }),
      );
      // The wait is its own substep; the boot after it counts as the runtime's again.
      if (waited) options.step?.('runtime', 'Starting the run runtime...');
      return waited;
    };
    try {
      for (const resource of resources) {
        await ensureResourceReady(slotId, runId, resource.id, beforeBoot, assertOwner, {
          ...options,
          bootTimeoutMs,
          showDetail,
          admitBoot,
        });
      }
    } finally {
      releasePermit?.();
    }
    showDetail(stepDetail);
    await assertOwner();
  });
}

/** Runs a wait that ends as soon as the launch no longer owns its slot. */
async function whileOwned<T>(
  assertOwner: () => Promise<void>,
  wait: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const lost = new AbortController();
  let settled = false;
  const watch = async () => {
    while (!settled) {
      await timers.setTimeout(OWNER_POLL_MS, undefined, { ref: false });
      if (!settled) await assertOwner().catch((error: unknown) => lost.abort(error));
      if (lost.signal.aborted) return;
    }
  };
  void watch();
  try {
    return await wait(lost.signal);
  } catch (error) {
    // The refusal that ended the wait says more than the cancelled wait does.
    if (lost.signal.aborted) throw lost.signal.reason;
    throw error;
  } finally {
    settled = true;
  }
}

export interface ResourceReadinessOptions {
  bootTimeoutMs?: number;
  pollMs?: number;
  showDetail?(detail: string): void;
  /** Called once a boot is needed; resolves when the host has room, true if that took a wait. */
  admitBoot?(): Promise<boolean>;
}

/** Shared boot, ownership fencing and health polling for fresh and retained workers. */
export async function ensureResourceReady(
  slotId: string,
  runId: string,
  resourceId: string,
  beforeBoot: () => Promise<void>,
  assertOwner: () => Promise<void>,
  options: ResourceReadinessOptions = {},
): Promise<void> {
  const vars = await loadSlotVars(slotId);
  const bootTimeoutMs =
    options.bootTimeoutMs ??
    runtimeBootTimeoutMs((await loadProjectVars(vars.projectName)).projectJson);
  const showDetail = (detail: string) => options.showDetail?.(detail);
  await assertOwner();
  let observed = await probeResourceStatus(slotId, resourceId);
  await assertOwner();
  if (observed.status === 'stopped' && (await options.admitBoot?.())) {
    // It may have come up while this launch queued.
    observed = await probeResourceStatus(slotId, resourceId);
    await assertOwner();
  }
  if (observed.status === 'running') return;
  if (observed.status !== 'stopped')
    throw new Error(
      `Runtime ${resourceId} on ${slotId} is ${observed.status}: ${observed.detail ?? 'health unavailable'}`,
    );
  let deadline = 0;
  let ready = observed;
  const starting = `Starting ${resourceId} on ${slotId} (up to ${Math.ceil(bootTimeoutMs / 1000)} s)`;
  showDetail(starting);
  // Reuse the slot/device ownership fence of the capability registry. A pack's
  // server hook may also launch its device, so inspect device claims for both.
  const controlled = await getRuntimeCapabilityRegistry().withSlotResourceShutdown(
    slotId,
    runId,
    resourceId,
    true,
    async () => {
      showDetail(starting);
      await beforeBoot();
      await assertOwner();
      const active = getActiveResource(slotId, resourceId);
      if (active && active.runId !== runId && (await probeResourceProcess(vars, active.pid)))
        throw new Error(
          `Runtime ${resourceId} on ${slotId} has a foreign live process; boot refused`,
        );
      deadline = Date.now() + bootTimeoutMs;
      const result = await executeResourceControl(slotId, resourceId, 'boot', undefined, runId, {
        bootTimeoutMs,
      });
      await assertOwner();
      if (!result.ok)
        throw new Error(
          `Runtime ${resourceId} on ${slotId} failed to boot: ${result.detail ?? 'unknown failure'}`,
        );
      ready = await probeResourceStatus(slotId, resourceId);
      await assertOwner();
    },
    () => showDetail(`Waiting for an earlier runtime action on ${slotId}`),
  );
  if (!controlled.ok) throw new Error(`Runtime ${resourceId} on ${slotId}: ${controlled.reason}`);
  // A host still busy from the boot (CoreSimulator right after `simctl boot`) can
  // time out one health probe, so keep probing within the launch budget, outside
  // the slot's runtime control queue.
  while (ready.status === 'stopped' && Date.now() < deadline) {
    await timers.setTimeout(Math.min(options.pollMs ?? HEALTH_POLL_MS, deadline - Date.now()));
    if (Date.now() >= deadline) break;
    ready = await probeResourceStatus(slotId, resourceId);
    await assertOwner();
  }
  if (ready.status !== 'running')
    throw new Error(
      `Runtime ${resourceId} on ${slotId} is ${ready.status} after boot: ${ready.detail ?? 'not healthy'}`,
    );
}
