import {
  workGraphNodeDependencies,
  type WorkGraphNodeLink,
  workGraphNodeLinks,
  workGraphNodeNeedsAttention,
  workGraphNodeTitle,
  type WorkGraphProjection,
  workGraphSessionMeta,
  type WorkNode,
} from '@farmslot/protocol';

/** Display model for one expanded node row in the Companion Plan graph card. */
export interface PlanGraphNodeView {
  id: string;
  title: string;
  kind: WorkNode['kind'];
  meta: string;
  attention: boolean;
  blockedBy: string[];
  unblocks: string[];
  links: WorkGraphNodeLink[];
}

/**
 * Expanded node rows for one graph, built from the shared node views so titles, session meta,
 * dependencies and one-tap targets match Command Center. Companion only appends node status.
 */
export function planGraphNodeViews(
  projection: Pick<WorkGraphProjection, 'nodes' | 'edges'>,
  titleById?: ReadonlyMap<string, string>,
): PlanGraphNodeView[] {
  const deps = workGraphNodeDependencies(projection, titleById);
  return projection.nodes.map((node) => ({
    id: node.id,
    title: workGraphNodeTitle(node, titleById),
    kind: node.kind,
    meta:
      node.kind === 'session'
        ? `${workGraphSessionMeta(node)} · ${node.status}`
        : `${node.status}${node.onFailure ? ` · onFailure:${node.onFailure}` : ''}`,
    attention: workGraphNodeNeedsAttention(node),
    blockedBy: deps.get(node.id)?.blockedBy ?? [],
    unblocks: deps.get(node.id)?.unblocks ?? [],
    links: workGraphNodeLinks(node),
  }));
}
