import { html, nothing } from 'lit';

import {
  buildSessionControlPlaneView,
  type NativeSessionInfo,
  sessionControlPlaneKey,
  type SessionRollupStatus,
  type SessionTreeNode,
} from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';
import { formatElapsedCompact } from '../plan/execution-plan-model.js';

// ADR-079 section 4: child-lane badge and expand toggle on pinned sessions.
export type Lane = SessionTreeNode<NativeSessionInfo>;

const treeCache = new WeakMap<ReadonlyMap<string, NativeSessionInfo>, Map<string, Lane>>();
/** Sidebar-only disclosure state; a reload starts collapsed. */
const expandedPins = new Set<string>();
const closedLanesShown = new Set<string>();

/** Lane states that show a live elapsed time; the sidebar clock runs only while one is unfolded. */
const TIMED_STATES: ReadonlySet<NativeSessionInfo['state']> = new Set(['starting', 'running']);
const LANE_CLOCK_MS = 30_000;
let laneClock: ReturnType<typeof setInterval> | undefined;
let laneTick = 0;
let renderedSinceTick = true;

const STATUS_DOT: Readonly<Record<SessionRollupStatus, string>> = {
  attention: `background:${colors.statusWarn}`,
  running: `background:${colors.statusOk}`,
  idle: `background:${colors.textSecondary}`,
  closed: `border:1px solid ${colors.textMuted}`,
};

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

/** What is unfolded under a pin, so a memoized card re-renders when either toggle moves. */
export function pinnedLaneDisclosure(key: string): 'none' | 'open' | 'all' {
  if (!expandedPins.has(key)) return 'none';
  return closedLanesShown.has(key) ? 'all' : 'open';
}

function togglePinnedLaneList(key: string): void {
  if (!expandedPins.delete(key)) expandedPins.add(key);
}

function toggleClosedLanes(key: string): void {
  if (!closedLanesShown.delete(key)) closedLanesShown.add(key);
}

/**
 * Keep the 30s elapsed clock running only while `ticking`. Every sidebar render calls this, so a
 * tick with no render since the last one means the list is gone and the clock stops itself.
 */
export function syncLaneClock(ticking: boolean, requestUpdate: () => void): void {
  renderedSinceTick = true;
  if (ticking === (laneClock !== undefined)) return;
  if (!ticking) {
    clearInterval(laneClock);
    laneClock = undefined;
    return;
  }
  laneClock = setInterval(() => {
    if (!renderedSinceTick) return syncLaneClock(false, requestUpdate);
    renderedSinceTick = false;
    laneTick += 1;
    requestUpdate();
  }, LANE_CLOCK_MS);
}

/** True when the pin is unfolded and one of its lanes shows a live elapsed time. */
export function needsLaneClock(key: string, lanes: readonly Lane[]): boolean {
  return expandedPins.has(key) && lanes.some((lane) => TIMED_STATES.has(lane.session.state));
}

/** Moves on each clock tick for an unfolded pin, so its memoized card redraws elapsed times. */
export function pinnedLaneClock(key: string): number {
  return expandedPins.has(key) ? laneTick : 0;
}

/** Lanes by what they or anything beneath them is doing; the tree's name order breaks ties. */
function lanesByStatus(lanes: readonly Lane[]): Record<SessionRollupStatus, Lane[]> {
  const groups: Record<SessionRollupStatus, Lane[]> = {
    attention: [],
    running: [],
    idle: [],
    closed: [],
  };
  for (const lane of lanes) groups[lane.rollup.status].push(lane);
  return groups;
}

function laneHref(session: NativeSessionInfo): string {
  return `#native?sessionId=${encodeURIComponent(session.id)}&executionNodeId=${encodeURIComponent(session.executionNodeId)}`;
}

/** When an active lane's turn, else its session, started; absent if missing, invalid or ahead. */
function laneStart(session: NativeSessionInfo, now: number) {
  if (!TIMED_STATES.has(session.state)) return undefined;
  const at = session.turnStartedAt ?? session.startedAt;
  const ms = Date.parse(at ?? '');
  if (!Number.isFinite(ms) || ms > now) return undefined;
  return { ms, what: session.turnStartedAt ? 'Turn' : 'Session' };
}

/** Row tooltip: name, state with its error, and when an active lane started. */
function laneTitle(
  label: string,
  state: string,
  session: NativeSessionInfo,
  start?: { ms: number; what: string },
) {
  return [
    label,
    session.error ? `${state}: ${session.error}` : state,
    start ? `${start.what} started ${new Date(start.ms).toLocaleString()}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function renderLane(lane: Lane, now: number) {
  const { status, attention } = lane.rollup;
  const label =
    lane.session.hierarchy?.laneLabel || lane.session.name || lane.session.id.slice(0, 8);
  const start = laneStart(lane.session, now);
  const state = start
    ? `${lane.session.state} · ${formatElapsedCompact(now - start.ms)}`
    : lane.session.state;
  return html`<a
    class="fa-pinned-lane"
    style=${`display:flex;align-items:center;gap:6px;min-width:0;text-decoration:none;color:${attention ? colors.statusWarn : colors.textSecondary}`}
    href=${laneHref(lane.session)}
    data-pinned-lane=${lane.key}
    data-lane-status=${status}
    title=${laneTitle(label, state, lane.session, start)}
    ><span
      aria-hidden="true"
      style=${`flex:none;box-sizing:border-box;width:7px;height:7px;border-radius:50%;${STATUS_DOT[status]}`}
    ></span
    ><span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"
      >${label}</span
    ><span style="flex:none">${state}</span></a
  >`;
}

export function renderPinnedChildLanes(key: string, lanes: readonly Lane[], onToggle: () => void) {
  if (lanes.length === 0) return nothing;
  const disclosure = pinnedLaneDisclosure(key);
  const expanded = disclosure !== 'none';
  const groups = lanesByStatus(lanes);
  const closed = groups.closed;
  const active = groups.attention.length + groups.running.length;
  const attention = lanes.reduce((sum, lane) => sum + lane.rollup.attention, 0);
  const now = Date.now();
  const row = (lane: Lane) => renderLane(lane, now);
  const onClick = (toggle: (key: string) => void) => (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    toggle(key);
    onToggle();
  };
  return html`<button
      type="button"
      class="fa-pinned-lanes-toggle"
      style=${`position:absolute;top:5px;right:28px;padding:0 6px;border:1px solid ${colors.bgCardHover};border-radius:999px;background:${colors.bgSurface};font-size:10px;cursor:pointer;color:${attention ? colors.statusWarn : colors.textSecondary}`}
      data-testid="pinned-child-lanes-toggle"
      aria-expanded=${expanded ? 'true' : 'false'}
      title=${`${lanes.length} child ${lanes.length === 1 ? 'lane' : 'lanes'}: ${active} active, ${groups.idle.length} idle, ${closed.length} closed${attention ? `; ${attention} need input` : ''}`}
      @click=${onClick(togglePinnedLaneList)}
    >
      ${expanded ? '▾' : '▸'}
      ${active}/${lanes.length}${attention ? html` · ${attention}!` : nothing}
    </button>
    ${expanded
      ? html`<div
          class="fa-pinned-lanes"
          data-testid="pinned-child-lanes"
          style="display:grid;grid-template-columns:minmax(0,1fr);gap:2px;padding:2px 0 2px 14px;font-size:11px"
        >
          ${[...groups.attention, ...groups.running, ...groups.idle].map(row)}
          ${closed.length
            ? html`<button
                  type="button"
                  style=${`justify-self:start;padding:0;border:0;background:none;font:inherit;cursor:pointer;color:${colors.textSecondary}`}
                  data-testid="pinned-closed-lanes-toggle"
                  aria-expanded=${disclosure === 'all' ? 'true' : 'false'}
                  @click=${onClick(toggleClosedLanes)}
                >
                  ${disclosure === 'all' ? 'Hide' : `+${closed.length}`} closed
                </button>
                ${disclosure === 'all' ? closed.map(row) : nothing}`
            : nothing}
        </div>`
      : nothing}`;
}
