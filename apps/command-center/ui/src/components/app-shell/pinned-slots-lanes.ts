import { html, nothing } from 'lit';

import {
  buildSessionControlPlaneView,
  type NativeSessionInfo,
  sessionControlPlaneKey,
  type SessionTreeNode,
} from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';

// ADR-079 section 4: child-lane badge and expand toggle on pinned sessions.
export type Lane = SessionTreeNode<NativeSessionInfo>;

const treeCache = new WeakMap<ReadonlyMap<string, NativeSessionInfo>, Map<string, Lane>>();
/** Sidebar-only disclosure state; a reload starts collapsed. */
const expandedPins = new Set<string>();

function indexTree(sessions: ReadonlyMap<string, NativeSessionInfo>): Map<string, Lane> {
  const cached = treeCache.get(sessions);
  if (cached) return cached;
  const index = new Map<string, Lane>();
  const visit = (node: Lane) => {
    index.set(node.key, node);
    node.children.forEach(visit);
  };
  buildSessionControlPlaneView([...sessions.values()], 'hierarchy').groups.forEach((group) =>
    group.nodes.forEach(visit),
  );
  treeCache.set(sessions, index);
  return index;
}

/** Direct child lanes the tree places under a pinned session, including promoted grandchildren. */
export function pinnedChildLanes(
  sessions: ReadonlyMap<string, NativeSessionInfo>,
  executionNodeId: string,
  sessionId: string,
): readonly Lane[] {
  return (
    indexTree(sessions).get(sessionControlPlaneKey(executionNodeId, sessionId))?.children ?? []
  );
}

export function isPinnedLaneListExpanded(key: string): boolean {
  return expandedPins.has(key);
}

function togglePinnedLaneList(key: string): void {
  if (!expandedPins.delete(key)) expandedPins.add(key);
}

function laneHref(session: NativeSessionInfo): string {
  return `#native?sessionId=${encodeURIComponent(session.id)}&executionNodeId=${encodeURIComponent(session.executionNodeId)}`;
}

export function renderPinnedChildLanes(key: string, lanes: readonly Lane[], onToggle: () => void) {
  if (lanes.length === 0) return nothing;
  const expanded = isPinnedLaneListExpanded(key);
  const attention = lanes.reduce((sum, lane) => sum + lane.rollup.attention, 0);
  return html`<button
      type="button"
      class="fa-pinned-lanes-toggle"
      style=${`position:absolute;top:5px;right:28px;padding:0 6px;border:1px solid ${colors.bgCardHover};border-radius:999px;background:${colors.bgSurface};font-size:10px;cursor:pointer;color:${attention ? colors.statusWarn : colors.textSecondary}`}
      data-testid="pinned-child-lanes-toggle"
      aria-expanded=${expanded ? 'true' : 'false'}
      title=${`${lanes.length} child ${lanes.length === 1 ? 'lane' : 'lanes'}${attention ? `, ${attention} need input` : ''}`}
      @click=${(event: Event) => {
        event.preventDefault();
        event.stopPropagation();
        togglePinnedLaneList(key);
        onToggle();
      }}
    >
      ${expanded ? '▾' : '▸'} ${lanes.length}${attention ? html` · ${attention}!` : nothing}
    </button>
    ${expanded
      ? html`<div
          class="fa-pinned-lanes"
          data-testid="pinned-child-lanes"
          style="display:grid;gap:2px;padding:2px 0 2px 14px;font-size:11px"
        >
          ${lanes.map(
            (lane) =>
              html`<a
                class="fa-pinned-lane"
                style=${`display:flex;justify-content:space-between;text-decoration:none;color:${lane.rollup.attention ? colors.statusWarn : colors.textSecondary}`}
                href=${laneHref(lane.session)}
                data-pinned-lane=${lane.key}
                >${lane.session.hierarchy?.laneLabel ||
                lane.session.name ||
                lane.session.id.slice(0, 8)} <span>${lane.session.state}</span></a
              >`,
          )}
        </div>`
      : nothing}`;
}
