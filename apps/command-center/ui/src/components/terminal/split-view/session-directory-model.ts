// One `#sessions` directory over Chat sessions and tmux terminals. Both kinds go through the
// shared `buildSessionControlPlaneView`, so Tree, Repo, PR / Work and Flat group them the same
// way every other surface groups Chat sessions.
import {
  buildSessionControlPlaneView,
  type NativeSessionInfo,
  type NativeSessionWorkLinks,
  parseSessionWorkLinkInput,
  type RunListRow,
  type SessionControlPlaneSession,
  type SessionControlPlaneView,
  type SessionGroupMode,
  type TmuxWorkerRef,
  tmuxWorkerRefsMatch,
  type TmuxWorkerSummary,
  type TmuxWorkerWatchEntry,
} from '@farmslot/protocol';

import { watchEntryDescription, workerDescription } from '../split-view-model.js';

import {
  classifyTmuxWorkerAttention,
  type SessionAttentionKind,
  type SessionAttentionStatus,
} from './attention-model.js';
import type { NativeSessionMatch } from './session-tree-renderers.js';

export interface ChatDirectorySource {
  kind: 'chat';
  session: NativeSessionInfo;
  attention: SessionAttentionStatus;
  cue?: string;
}

export interface TmuxDirectorySource {
  kind: 'tmux';
  ref: TmuxWorkerRef;
  windowCount: number;
  open?: TmuxWorkerRef;
  title: string;
  description: string;
  worker?: TmuxWorkerSummary;
  /** Set for starred sessions; removing it unstars. */
  watchEntry?: TmuxWorkerWatchEntry;
  attention: SessionAttentionStatus;
}

export type DirectoryEntry = SessionControlPlaneSession & {
  source: ChatDirectorySource | TmuxDirectorySource;
};

export interface SessionDirectoryInput {
  group: SessionGroupMode;
  matchingNative: readonly NativeSessionMatch[];
  /** `matchingNative` is a search result, best match first. */
  nativeRanked: boolean;
  tmuxSessions: readonly TmuxDirectorySession[];
  runs: readonly RunListRow[];
  /** tmux panes tiled in the grid; tiled shells are never hidden. */
  openWorkers: readonly TmuxWorkerRef[];
  showIdleShells: boolean;
}

export interface SessionDirectory {
  view: SessionControlPlaneView<DirectoryEntry>;
  entryCount: number;
  /** Idle shells left out because `Hide idle shells` is on. */
  hiddenIdleShells: number;
}

const TMUX_STATE: Readonly<Record<SessionAttentionKind, SessionControlPlaneSession['state']>> = {
  'needs-input': 'waiting',
  stalled: 'idle',
  working: 'running',
  idle: 'idle',
};

/** A run's ticket or PR as work links, so its terminal joins the same PR / Work group as chats. */
function runWorkLinks(
  run: RunListRow | undefined,
): Pick<NativeSessionWorkLinks, 'prs' | 'tickets'> {
  const parsed = run?.ticketOrPr ? parseSessionWorkLinkInput(run.ticketOrPr) : undefined;
  if (!run || !parsed?.ok) return { prs: [], tickets: [] };
  const linked = { source: 'auto' as const, attachedAt: run.createdAt };
  return {
    prs: (parsed.add.prs ?? []).map((pr) => ({ ...pr, ...linked })),
    tickets: (parsed.add.tickets ?? []).map((ticket) => ({ ...ticket, ...linked })),
  };
}

export function tmuxSessionKey(ref: TmuxWorkerRef): string {
  return JSON.stringify([ref.nodeId, ref.session]);
}

const priority: Record<SessionAttentionKind, number> = {
  'needs-input': 3,
  working: 2,
  stalled: 1,
  idle: 0,
};

export interface TmuxDirectorySession {
  ref: TmuxWorkerRef;
  workers: TmuxWorkerSummary[];
  worker?: TmuxWorkerSummary;
  watchEntry?: TmuxWorkerWatchEntry;
  attention: SessionAttentionStatus;
}

/** Group before search and attention filters so a matching pane never hides its siblings. */
export function groupTmuxSessions(
  workers: readonly TmuxWorkerSummary[],
  watches: readonly TmuxWorkerWatchEntry[],
): TmuxDirectorySession[] {
  const groups = new Map<string, TmuxDirectorySession>();
  for (const watchEntry of watches) {
    const { ref } = watchEntry;
    const key = tmuxSessionKey(ref);
    if (!groups.has(key))
      groups.set(key, {
        ref,
        watchEntry,
        workers: [],
        attention: classifyTmuxWorkerAttention(undefined),
      });
  }
  // The inventory includes watched panes. A watch contributes metadata, never another pane.
  for (const worker of workers) {
    const { ref } = worker;
    const key = tmuxSessionKey(ref);
    const attention = classifyTmuxWorkerAttention(worker);
    const group = groups.get(key);
    if (!group) {
      groups.set(key, { ref, worker, workers: [worker], attention });
      continue;
    }
    group.workers.push(worker);
    if (
      !group.worker ||
      priority[attention.kind] > priority[group.attention.kind] ||
      (attention.kind === group.attention.kind && worker.active && !group.worker.active)
    ) {
      group.worker = worker;
      group.ref = ref;
      group.attention = attention;
    }
  }
  return [...groups.values()];
}

/** Keep the saved star intact when its exact pane has closed but another window survives. */
export function watchlistTargets(
  watches: TmuxWorkerWatchEntry[],
  workers: readonly TmuxWorkerSummary[],
): TmuxWorkerWatchEntry[] {
  if (watches.every((entry) => entry.live)) return watches;
  const sessions = new Map(
    groupTmuxSessions(workers, []).map(({ ref }) => [tmuxSessionKey(ref), ref]),
  );
  return watches.map((entry) => {
    const fallback = !entry.live && sessions.get(tmuxSessionKey(entry.ref));
    return fallback ? { ...entry, ref: fallback } : entry;
  });
}

function tmuxEntry(
  { ref, worker, workers, watchEntry, attention }: TmuxDirectorySession,
  runsById: ReadonlyMap<string, RunListRow>,
  open?: TmuxWorkerRef,
): DirectoryEntry {
  const title = ref.session;
  const description = worker
    ? workerDescription(worker)
    : watchEntry
      ? watchEntryDescription(watchEntry)
      : title;
  const windowCount = new Set(workers.map(({ ref }) => ref.window).filter(Boolean)).size;
  const run = worker?.linkedRunId ? runsById.get(worker.linkedRunId) : undefined;
  const branch = worker?.branch ?? run?.branch;
  return {
    id: `tmux:${tmuxSessionKey(ref)}`,
    executionNodeId: ref.nodeId,
    state: worker ? TMUX_STATE[attention.kind] : 'closed',
    name: title,
    workLinks: {
      ...(run?.project ? { project: run.project } : {}),
      ...(branch ? { branch } : {}),
      ...runWorkLinks(run),
      runIds: run ? [run.id] : [],
      dropIds: [],
    },
    source: {
      kind: 'tmux',
      ref,
      title,
      windowCount,
      open,
      description,
      ...(worker ? { worker } : {}),
      ...(watchEntry ? { watchEntry } : {}),
      attention,
    },
  };
}

function chatEntry({ session, attention, cue }: NativeSessionMatch): DirectoryEntry {
  return {
    id: session.id,
    executionNodeId: session.executionNodeId,
    state: session.state,
    ...(session.name ? { name: session.name } : {}),
    ...(session.hierarchy ? { hierarchy: session.hierarchy } : {}),
    ...(session.workLinks ? { workLinks: session.workLinks } : {}),
    ...(session.cwdGit ? { cwdGit: session.cwdGit } : {}),
    ...(session.secondaryRepos?.length ? { secondaryRepos: session.secondaryRepos } : {}),
    ...(session.secondaryRepoCount ? { secondaryRepoCount: session.secondaryRepoCount } : {}),
    ...(session.prCount ? { prCount: session.prCount } : {}),
    ...(session.pendingRequestSince ? { pendingRequestSince: session.pendingRequestSince } : {}),
    source: { kind: 'chat', session, attention, ...(cue ? { cue } : {}) },
  };
}

const SHELL_COMMANDS: ReadonlySet<string> = new Set(['bash', 'dash', 'fish', 'ksh', 'sh', 'zsh']);

/** tmux reports a login shell as `-zsh`; a full path can also show up. */
function isShellCommand(command: string | undefined): boolean {
  const name = command?.trim().replace(/^-/, '').split('/').pop();
  return Boolean(name && SHELL_COMMANDS.has(name));
}

/**
 * An unstarred, untiled pane sitting at a shell prompt with no run behind it: noise until the
 * operator asks for it. Needs positive evidence (the pane's foreground process is a shell);
 * editors, unknown processes and run-linked panes always stay visible.
 */
function isIdleShell(worker: TmuxWorkerSummary): boolean {
  if (worker.dead || !isShellCommand(worker.command)) return false;
  // The classifier falls back to idle for unknown activity; hiding needs a real idle reading.
  const { state, attentionReason } = worker.status;
  if (state !== 'idle' && state !== 'waiting' && attentionReason !== 'idle') return false;
  if (worker.linkedRunId || worker.linkedSlotId || worker.linkedRunner) return false;
  return !worker.processRunnerIds?.length;
}

export function buildSessionDirectory(input: SessionDirectoryInput): SessionDirectory {
  const runsById = new Map(input.runs.map((run) => [run.id, run]));
  const shownTmux: DirectoryEntry[] = [];
  for (const session of input.tmuxSessions) {
    // A linked tmux session can also have this exact pane tiled under another name.
    const open = input.openWorkers.find(
      (ref) =>
        (ref.nodeId === session.ref.nodeId && ref.session === session.ref.session) ||
        session.workers.some((worker) => tmuxWorkerRefsMatch(ref, worker.ref)),
    );
    if (
      !input.showIdleShells &&
      !session.watchEntry &&
      !open &&
      session.attention.kind === 'idle' &&
      session.workers.every(isIdleShell)
    )
      continue;
    shownTmux.push(tmuxEntry(session, runsById, open));
  }
  const entries = [...input.matchingNative.map(chatEntry), ...shownTmux];
  return {
    // Ranked search keeps chat hits first in rank order; terminals follow.
    view: buildSessionControlPlaneView(entries, input.group, input.nativeRanked),
    entryCount: entries.length,
    hiddenIdleShells: input.tmuxSessions.length - shownTmux.length,
  };
}
