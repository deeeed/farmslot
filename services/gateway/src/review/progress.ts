import { readFile } from 'node:fs/promises';

import { watch } from 'chokidar';

import { type AgentRole, Events, type NodeFsChangedPayload } from '@farmslot/protocol';

import { loadSlotVars } from '../core/config.js';
import { isLocal } from '../core/exec.js';
import { GatewayMethodError } from '../core/method-error.js';
import { getNode } from '../fleet/machine-registry.js';
import { sendNodeRequest } from '../fleet/node-rpc.js';
import { taskProgress } from '../methods/task.js';
import {
  assertFileObservationsAdmitted,
  forgetNodeFileObservation,
  watchNodeFile,
} from '../resources/node-file-observations.js';
import { registerProgressObservation } from '../resources/progress-observations.js';
import { publishProgressResources } from '../resources/run-changes.js';
import { getRun, updateRunStep } from '../runs/store.js';
import { gatewayChokidarOptions } from '../utils/chokidar-options.js';

import { debugReviewLog } from './snapshots.js';

// ─── Progress watcher ───
// Watches REVIEW.md checkboxes and updates the run step detail in real-time.
// This surfaces review progress in the pipeline canvas.

type BroadcastFn = (event: string, payload: unknown) => void;
let broadcastFn: BroadcastFn = () => {};

/** Publish persisted launch/acceptance state before checklist progress begins. */
export function broadcastReviewRun(runId: string): void {
  broadcastFn(Events.RUN_UPDATED, { run: getRun(runId) });
}

export function initReviewProgress(broadcast: BroadcastFn): void {
  broadcastFn = broadcast;
}

// Remote progress watcher registry — maps machine|path to the compute callback
// so node.fs.changed events can be dispatched to the right review watcher.
// Gateway has no local filesystem view of a node's repo, so remote slots need
// the node daemon's fs.watch to drive the same progress UI updates.
interface RemoteProgressEntry {
  machine: string;
  path: string;
  watchRequestId?: string;
  onContent: (content: string) => void;
  onUnavailable: () => void;
}
const remoteProgressEntries = new Map<string, RemoteProgressEntry>();

export function invalidateReviewProgressForMachine(machine: string): void {
  for (const entry of remoteProgressEntries.values())
    if (entry.machine === machine) entry.onUnavailable();
}

export function handleReviewFsChanged(payload: NodeFsChangedPayload): boolean {
  for (const entry of remoteProgressEntries.values()) {
    if (
      entry.watchRequestId &&
      entry.watchRequestId === payload.requestId &&
      entry.machine === payload.machine &&
      entry.path === payload.path
    ) {
      if (payload.kind === 'deleted' || payload.kind === 'error') entry.onUnavailable();
      else entry.onContent(payload.content);
      return true;
    }
  }
  return false;
}

const PROGRESS_WATCH_OPTIONS = { persistent: false, ignoreInitial: true } as const;

export function startProgressWatcher(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  filePath: string,
  runId: string,
  label = 'Review',
  options: { contextId?: string; role?: AgentRole; isCurrent?: () => boolean } = {},
): { stop: () => Promise<void>; ready: Promise<void> } {
  let lastProgress = '';
  let stopped = false;
  const fallbackContextId = label === 'Fix' ? 'review-fix' : 'review';
  const contextId = options.contextId ?? fallbackContextId;
  const role = options.role ?? (fallbackContextId as AgentRole);
  let failure: unknown = new GatewayMethodError(
    'RESOURCE_OBSERVATION_UNAVAILABLE',
    'The review watch is still arming.',
  );
  let remoteId: string | undefined;
  const local = isLocal(vars.host, vars.machine);
  const unregister = registerProgressObservation({
    runId,
    contextId,
    path: filePath,
    current: () => !stopped && options.isCurrent?.() !== false,
    check: () => {
      if (failure) throw failure;
      if (!local) {
        if (!remoteId)
          throw new GatewayMethodError(
            'RESOURCE_OBSERVATION_UNAVAILABLE',
            'The review node watch is not armed.',
          );
        assertFileObservationsAdmitted([remoteId])();
      }
    },
  });

  const compute = async (content: string): Promise<void> => {
    if (stopped || options.isCurrent?.() === false) return;
    failure = undefined;
    publishProgressResources(vars.slotId, runId, contextId);
    const total = (content.match(/- \[[ x]\]/g) || []).length;
    const done = (content.match(/- \[x\]/gi) || []).length;
    const progress = `${done}/${total}`;
    if (progress === lastProgress) return;
    lastProgress = progress;
    updateRunStep(runId, 'review', { detail: `${label}: ${progress} steps` });
    broadcastFn(Events.RUN_UPDATED, { run: getRun(runId) });
    try {
      const structuredProgress = await taskProgress({
        slotId: vars.slotId,
        runId,
        contextId,
        role,
      });
      if (stopped || options.isCurrent?.() === false) return;
      broadcastFn(Events.TASK_PROGRESS_UPDATED, {
        slotId: vars.slotId,
        runId,
        role,
        contextId,
        progress: structuredProgress,
      });
    } catch (err) {
      console.warn(
        `[review] failed to broadcast ${contextId} task progress for ${runId.slice(0, 8)}: ${(err as Error).message}`,
      );
    }
  };

  if (local) {
    const watcher = watch(filePath, gatewayChokidarOptions(PROGRESS_WATCH_OPTIONS));
    const onUpdate = async () => {
      try {
        await compute(await readFile(filePath, 'utf-8'));
      } catch (err) {
        if (stopped || options.isCurrent?.() === false) return;
        failure = err;
        publishProgressResources(vars.slotId, runId, contextId);
        console.warn(
          `[review] progress file read skipped for ${filePath}: ${(err as Error).message}`,
        );
      }
    };
    watcher.on('error', (error) => {
      failure = error;
      publishProgressResources(vars.slotId, runId, contextId);
    });
    watcher.on('change', onUpdate);
    watcher.on('add', onUpdate);
    watcher.on('unlink', onUpdate);
    const ready = new Promise<void>((resolve, reject) => {
      watcher.on('ready', () => {
        void onUpdate().then(resolve, reject);
      });
      watcher.on('error', reject);
    });
    return {
      ready,
      stop: async () => {
        stopped = true;
        unregister();
        await watcher.close();
      },
    };
  }

  // Remote slot — register callback for node.fs.changed dispatch + start node-side watch
  const key = `${vars.machine}|${filePath}|${runId}|${label}|${contextId}`;
  const entry: RemoteProgressEntry = {
    machine: vars.machine,
    path: filePath,
    onContent: (content) => {
      void compute(content).catch((err) => {
        console.warn(
          `[review] remote progress update skipped for ${filePath}: ${(err as Error).message}`,
        );
      });
    },
    onUnavailable: () => {
      if (!stopped && options.isCurrent?.() !== false)
        publishProgressResources(vars.slotId, runId, contextId);
    },
  };
  remoteProgressEntries.set(key, entry);
  const node = getNode(vars.machine);
  if (node) {
    watchNodeFile(
      node,
      filePath,
      (id) => {
        entry.watchRequestId = id;
        remoteId = id;
      },
      entry.onUnavailable,
    )
      .then(() => {
        if (!stopped) {
          failure = undefined;
          publishProgressResources(vars.slotId, runId, contextId);
        }
      })
      .catch((err) => {
        failure = err;
        debugReviewLog(
          `[review] remote fs.watch failed for ${filePath}: ${(err as Error).message}`,
        );
      });
  } else {
    debugReviewLog(`[review] no node for ${vars.machine} — progress updates will be silent`);
  }
  return {
    ready: Promise.resolve(),
    stop: async () => {
      stopped = true;
      unregister();
      if (remoteProgressEntries.get(key) === entry) remoteProgressEntries.delete(key);
      if (!entry.watchRequestId) return;
      forgetNodeFileObservation(entry.watchRequestId);
      const liveNode = getNode(vars.machine);
      if (liveNode) {
        await sendNodeRequest(liveNode, 'fs.watch.stop', { requestId: entry.watchRequestId });
      }
      // Node disconnect closes its connection-owned filesystem watches.
    },
  };
}
