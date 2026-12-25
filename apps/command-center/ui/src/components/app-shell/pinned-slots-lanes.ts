import { html, nothing } from 'lit';
import { AsyncDirective, directive } from 'lit/async-directive.js';

import {
  buildSessionControlPlaneView,
  laneDisplayTitle,
  type NativeSessionInfo,
  sessionControlPlaneKey,
  type SessionRollupStatus,
  type SessionTreeNode,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { colors } from '../../styles/theme-tokens.js';
import { formatElapsedCompact } from '../plan/execution-plan-model.js';
import { renderLiveSubagents } from '../shared/live-subagents.js';

// ADR-079 section 4: child-lane badge and expand toggle on pinned sessions.
export type Lane = SessionTreeNode<NativeSessionInfo>;

const treeCache = new WeakMap<ReadonlyMap<string, NativeSessionInfo>, Map<string, Lane>>();
/** Sidebar-only disclosure state; a reload starts collapsed. */
const expandedPins = new Set<string>();
const archivedLanesShown = new Set<string>();

/** Lane states that show a live elapsed time, as the session rollup counts them running. */
const TIMED_STATES: ReadonlySet<NativeSessionInfo['state']> = new Set(['starting', 'running']);
const LANE_CLOCK_MS = 30_000;
const mountedTimers = new Set<LaneElapsed>();
let laneClock: ReturnType<typeof setInterval> | undefined;
let stopConnectionWatch: (() => void) | undefined;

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

/** The listed session a pin points at. */
export function pinnedSession(
  sessions: ReadonlyMap<string, NativeSessionInfo>,
  executionNodeId: string,
  sessionId: string,
): NativeSessionInfo | undefined {
  return indexTree(sessions).get(sessionControlPlaneKey(executionNodeId, sessionId))?.session;
}

/** The subagents a pinned session is running, under its card. */
export function renderPinnedSubagents(session: NativeSessionInfo | undefined) {
  return session ? renderLiveSubagents(session, 'pinned') : nothing;
}

/** What is unfolded under a pin, so a memoized card re-renders when either toggle moves. */
export function pinnedLaneDisclosure(key: string): 'none' | 'open' | 'all' {
  if (!expandedPins.has(key)) return 'none';
  return archivedLanesShown.has(key) ? 'all' : 'open';
}

function togglePinnedLaneList(key: string): void {
  if (!expandedPins.delete(key)) expandedPins.add(key);
}

function toggleArchivedLanes(key: string): void {
  if (!archivedLanesShown.delete(key)) archivedLanesShown.add(key);
}

/**
 * One 30s clock for every mounted elapsed label. It runs only while a label is mounted and the
 * gateway is connected, and catches the labels up when the connection comes back.
 */
function syncLaneClock(): void {
  const run = mountedTimers.size > 0 && gateway.connectionState === 'connected';
  if (run && !laneClock) {
    laneClock = setInterval(() => mountedTimers.forEach((timer) => timer.tick()), LANE_CLOCK_MS);
  } else if (!run && laneClock) {
    clearInterval(laneClock);
    laneClock = undefined;
  }
  if (mountedTimers.size && !stopConnectionWatch) {
    stopConnectionWatch = gateway.onConnectionChange((state) => {
      const resumed = state === 'connected' && !laneClock;
      syncLaneClock();
      if (resumed) mountedTimers.forEach((timer) => timer.tick());
    });
  } else if (!mountedTimers.size && stopConnectionWatch) {
    stopConnectionWatch();
    stopConnectionWatch = undefined;
  }
}

/** `running · 26m`: a lane's state and how long since `startMs`. */
export function laneElapsedText(state: string, startMs: number, now = Date.now()): string {
  return `${state} · ${formatElapsedCompact(now - startMs)}`;
}

/**
 * An active lane's `state · elapsed` label. It redraws itself on the shared clock, so the memoized
 * pin card never re-renders for time alone, and leaves the clock once Lit removes it: the pin
 * folds, the lane stops running, or the shell unmounts.
 */
export class LaneElapsed extends AsyncDirective {
  private state = '';
  private startMs = 0;

  render(state: string, startMs: number): string {
    this.state = state;
    this.startMs = startMs;
    if (this.isConnected && !mountedTimers.has(this)) {
      mountedTimers.add(this);
      syncLaneClock();
    }
    return laneElapsedText(state, startMs);
  }

  tick(): void {
    this.setValue(laneElapsedText(this.state, this.startMs));
  }

  protected override disconnected(): void {
    mountedTimers.delete(this);
    syncLaneClock();
  }

  protected override reconnected(): void {
    mountedTimers.add(this);
    syncLaneClock();
    this.tick();
  }
}
const laneElapsed = directive(LaneElapsed);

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

const ARCHIVED_AFTER_MS = 24 * 60 * 60 * 1000;

const closedAt = ({ session }: Lane) => Date.parse(session.closedAt ?? session.startedAt ?? '');

/**
 * Closed lanes split at 24 hours: the recent ones stay in the tree, older ones fold away. A session
 * an older host closed has no close time, so its start stands in; with neither it stays in view.
 * A closed lane has no lanes of its own to hide: the tree lists those under the pin.
 */
export function splitClosedLanes(
  closed: readonly Lane[],
  now: number,
): { recent: Lane[]; archived: Lane[] } {
  const recent: Lane[] = [];
  const archived: Lane[] = [];
  for (const lane of closed) {
    (now - closedAt(lane) > ARCHIVED_AFTER_MS ? archived : recent).push(lane);
  }
  return { recent, archived };
}

/** Redraws an unfolded pin when its next lane turns 24 hours old; gone from the page, it stops. */
export class LaneArchiveWake extends AsyncDirective {
  private due = 0;
  private onDue: () => void = () => undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  render(recent: readonly Lane[], onDue: () => void): typeof nothing {
    const times = recent.map(closedAt).filter(Number.isFinite);
    // One past the mark, where the lane counts as older than 24 hours.
    this.due = times.length ? Math.min(...times) + ARCHIVED_AFTER_MS + 1 : 0;
    this.onDue = onDue;
    if (this.isConnected) this.schedule();
    return nothing;
  }

  private schedule(): void {
    clearTimeout(this.timer);
    this.timer = this.due
      ? setTimeout(() => this.onDue(), Math.max(0, this.due - Date.now()))
      : undefined;
  }

  protected override disconnected(): void {
    clearTimeout(this.timer);
  }

  protected override reconnected(): void {
    this.schedule();
  }
}
const laneArchiveWake = directive(LaneArchiveWake);

/** Folded lanes under an unfolded pin, so a memoized card re-renders when one turns 24 hours old. */
export function pinnedArchivedCount(key: string, lanes: readonly Lane[]): number {
  if (!expandedPins.has(key)) return 0;
  return splitClosedLanes(lanesByStatus(lanes).closed, Date.now()).archived.length;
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
  session: NativeSessionInfo,
  start?: { ms: number; what: string },
) {
  return [
    label,
    session.error ? `${session.state}: ${session.error}` : session.state,
    start ? `${start.what} started ${new Date(start.ms).toLocaleString()}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function renderLane(lane: Lane, now: number) {
  const { status, attention } = lane.rollup;
  const label = laneDisplayTitle(lane.session);
  const start = laneStart(lane.session, now);
  return html`<a
      class="fa-pinned-lane"
      href=${laneHref(lane.session)}
      data-pinned-lane=${lane.key}
      data-lane-status=${status}
      ?data-lane-attention=${attention > 0}
      title=${laneTitle(label, lane.session, start)}
      ><span
        aria-hidden="true"
        style=${`flex:none;box-sizing:border-box;width:7px;height:7px;border-radius:50%;${STATUS_DOT[status]}`}
      ></span
      ><span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"
        >${label}</span
      ><span style="flex:none"
        >${start ? laneElapsed(lane.session.state, start.ms) : lane.session.state}</span
      ></a
    >${renderPinnedSubagents(lane.session)}`;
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
  const { recent, archived } = splitClosedLanes(closed, now);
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
      data-testid="pinned-child-lanes-toggle"
      ?data-lane-attention=${attention > 0}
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
          style="display:grid;grid-template-columns:minmax(0,1fr);gap:2px;padding:2px 0 2px 8px;font-size:11px"
        >
          ${[...groups.attention, ...groups.running, ...groups.idle, ...recent].map(row)}
          ${laneArchiveWake(recent, onToggle)}
          ${archived.length
            ? html`<button
                  type="button"
                  class="fa-pinned-lanes-more"
                  data-testid="pinned-archived-lanes-toggle"
                  aria-expanded=${disclosure === 'all' ? 'true' : 'false'}
                  title="Lanes closed more than 24 hours ago"
                  @click=${onClick(toggleArchivedLanes)}
                >
                  ${disclosure === 'all' ? 'Hide' : `+${archived.length}`} archived
                </button>
                ${disclosure === 'all' ? archived.map(row) : nothing}`
            : nothing}
        </div>`
      : nothing}`;
}
