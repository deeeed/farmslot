import type { WorkEdge, WorkGraphUpsertEdgeParams } from '@farmslot/protocol';
import { WORK_GRAPH_ERROR_CODES } from '@farmslot/protocol';

export type EdgeRelationPreset = 'stack' | 'after' | 'merge' | 'rebase';

export interface EdgeRelationPresetOption {
  value: EdgeRelationPreset;
  label: string;
  shortBadge: string;
}

export const EDGE_RELATION_PRESETS: readonly EdgeRelationPresetOption[] = [
  { value: 'stack', label: 'Stacked PR (unlock on PR open)', shortBadge: '↳ Stack' },
  { value: 'after', label: 'After upstream completion', shortBadge: '→ After' },
  { value: 'merge', label: 'After upstream merge', shortBadge: '⏳ Merge' },
  { value: 'rebase', label: 'Rebase after merge', shortBadge: '🔀 Rebase' },
];

export function edgeRelationPresetForEdge(edge: WorkEdge): EdgeRelationPreset {
  if (edge.unlock.kind === 'rebase-onto') return 'rebase';
  if (edge.condition.kind === 'published') return 'stack';
  if (edge.condition.kind === 'merged') return 'merge';
  return 'after';
}

export function buildEdgeUpsertInput(options: {
  graphId: string;
  fromNodeId: string;
  toNodeId: string;
  preset: EdgeRelationPreset;
  edgeId?: string;
}): WorkGraphUpsertEdgeParams {
  const base = {
    ...(options.edgeId ? { id: options.edgeId } : {}),
    fromNodeId: options.fromNodeId,
    toNodeId: options.toNodeId,
    required: true,
  };
  switch (options.preset) {
    case 'stack':
      return {
        graphId: options.graphId,
        edge: {
          ...base,
          condition: { kind: 'published', trigger: 'pr-opened' },
          blocks: 'start',
          unlock: { kind: 'enqueue' },
        },
      };
    case 'merge':
      return {
        graphId: options.graphId,
        edge: {
          ...base,
          condition: { kind: 'merged' },
          blocks: 'start',
          unlock: { kind: 'enqueue' },
        },
      };
    case 'rebase':
      return {
        graphId: options.graphId,
        edge: {
          ...base,
          condition: { kind: 'merged' },
          blocks: 'completion',
          unlock: { kind: 'rebase-onto', flow: 'pr-complete' },
        },
      };
    case 'after':
      return {
        graphId: options.graphId,
        edge: {
          ...base,
          condition: { kind: 'family-done', outcome: 'success' },
          blocks: 'start',
          unlock: { kind: 'enqueue' },
        },
      };
  }
}

export function formatGraphMutationError(error: unknown): { message: string; isCycle: boolean } {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code ?? '')
      : '';
  const raw = error instanceof Error ? error.message : String(error);
  const isCycle = code === WORK_GRAPH_ERROR_CODES.CYCLE || /\bcycle\b/i.test(raw);
  if (isCycle) {
    return {
      isCycle: true,
      message: raw.startsWith('Cycle') ? raw : `Cycle rejected: ${raw}`,
    };
  }
  return { isCycle: false, message: raw };
}
