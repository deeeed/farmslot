/**
 * Store-side runtime adapter bridging `work-graph/store.ts` with
 * `stack-restack-executor.ts` (ADR-077 Phase 3).
 */

import { isStackedPrEdge, type Run, type WorkGraphSnapshot } from '@farmslot/protocol';

import type {
  ApplyStackedRestacksDependencies,
  ReconcileParentPrObservationRuntime,
} from './stack-restack-executor.js';
import type { StackRetargetResult } from './stack-retarget.js';

export function buildStoreRestackRuntime(deps: {
  graphs: Map<string, WorkGraphSnapshot>;
  withMutation<T>(op: () => Promise<T>): Promise<T>;
  persistGraph(snapshot: WorkGraphSnapshot): Promise<void>;
  emitGraph(snapshot: WorkGraphSnapshot): void;
  allRuns(): Run[];
  getRun(runId: string): Run | undefined;
  updateRun(runId: string, patch: Partial<Run>): Run;
  persistRun(run: Run, reason: string): Promise<void>;
  retargetPr(run: Run): Promise<StackRetargetResult>;
  enqueueRestore: ApplyStackedRestacksDependencies['enqueueRestore'];
  emitRunUpdated?: (run: Run) => void;
}): ReconcileParentPrObservationRuntime {
  return {
    listSnapshots: () => [...deps.graphs.values()],
    allRuns: deps.allRuns,
    getRun: deps.getRun,
    updateRun: deps.updateRun,
    persistRun: deps.persistRun,
    retargetPr: deps.retargetPr,
    enqueueRestore: deps.enqueueRestore,
    emitRunUpdated: deps.emitRunUpdated,
    recordLedger: async (graphId, entry, edgePatch) => {
      await deps.withMutation(async () => {
        const snapshot = deps.graphs.get(graphId);
        if (!snapshot) return;
        snapshot.ledger = snapshot.ledger.filter((item) => item.key !== entry.key);
        snapshot.ledger.push(entry);
        if (edgePatch) {
          const edge = snapshot.edges.find((item) => item.id === edgePatch.edgeId);
          if (edge) {
            edge.evidence = {
              ...(edge.evidence ?? {}),
              ...(edgePatch.prNumber ? { prNumber: edgePatch.prNumber } : {}),
              ...(edgePatch.headBranch ? { headBranch: edgePatch.headBranch } : {}),
              ...(edgePatch.headSha ? { headSha: edgePatch.headSha } : {}),
              ...(edgePatch.mergeSha ? { mergeSha: edgePatch.mergeSha } : {}),
              observedAt: entry.completedAt ?? entry.startedAt,
            };
          }
        }
        snapshot.graph.updatedAt = entry.completedAt ?? entry.startedAt;
        await deps.persistGraph(snapshot);
        deps.emitGraph(snapshot);
      });
    },
    recordObservedParentHead: async (graphId, parentNodeId, prNumber, headBranch, headSha) => {
      if (!headSha) return;
      await deps.withMutation(async () => {
        const snapshot = deps.graphs.get(graphId);
        if (!snapshot) return;
        let changed = false;
        const now = new Date().toISOString();
        for (const edge of snapshot.edges) {
          if (edge.fromNodeId !== parentNodeId || !isStackedPrEdge(edge)) continue;
          if (edge.evidence?.headSha === headSha && edge.evidence?.prNumber === prNumber) continue;
          edge.evidence = {
            ...(edge.evidence ?? {}),
            prNumber,
            headBranch,
            headSha,
            observedAt: now,
          };
          changed = true;
        }
        if (changed) {
          snapshot.graph.updatedAt = now;
          await deps.persistGraph(snapshot);
          deps.emitGraph(snapshot);
        }
      });
    },
  };
}
