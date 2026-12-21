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

import {
  encodeWorkerTerminalRef,
  watchEntryDescription,
  watchEntryTitle,
  workerDescription,
  workerTitle,
} from '../split-view-model.js';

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
  watchEntries: readonly TmuxWorkerWatchEntry[];
  liveWorkers: readonly TmuxWorkerSummary[];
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

function tmuxEntry(
  ref: TmuxWorkerRef,
  title: string,
  description: string,
  worker: TmuxWorkerSummary | undefined,
  runsById: ReadonlyMap<string, RunListRow>,
  watchEntry?: TmuxWorkerWatchEntry,
): DirectoryEntry {
  const attention = classifyTmuxWorkerAttention(worker);
  const run = worker?.linkedRunId ? runsById.get(worker.linkedRunId) : undefined;
  const branch = worker?.branch ?? run?.branch;
  return {
    id: `tmux:${encodeWorkerTerminalRef(ref)}`,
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
export function isIdleShell(entry: DirectoryEntry, openWorkers: readonly TmuxWorkerRef[]): boolean {
  const { source } = entry;
  if (source.kind !== 'tmux' || source.watchEntry || source.attention.kind !== 'idle') return false;
  const { worker } = source;
  if (!worker || worker.dead || !isShellCommand(worker.command)) return false;
  // The classifier falls back to idle for unknown activity; hiding needs a real idle reading.
  const { state, attentionReason } = worker.status;
  if (state !== 'idle' && state !== 'waiting' && attentionReason !== 'idle') return false;
  if (worker.linkedRunId || worker.linkedSlotId || worker.linkedRunner) return false;
  if (worker.processRunnerIds?.length) return false;
  return !openWorkers.some((open) => tmuxWorkerRefsMatch(open, source.ref));
}

export function buildSessionDirectory(input: SessionDirectoryInput): SessionDirectory {
  const runsById = new Map(input.runs.map((run) => [run.id, run]));
  const tmux = [
    ...input.watchEntries.map((entry) =>
      tmuxEntry(
        entry.ref,
        watchEntryTitle(entry),
        watchEntryDescription(entry),
        entry.worker,
        runsById,
        entry,
      ),
    ),
    ...input.liveWorkers.map((worker) =>
      tmuxEntry(worker.ref, workerTitle(worker), workerDescription(worker), worker, runsById),
    ),
  ];
  const idle = new Set(tmux.filter((entry) => isIdleShell(entry, input.openWorkers)));
  const shownTmux = input.showIdleShells ? tmux : tmux.filter((entry) => !idle.has(entry));
  const entries = [...input.matchingNative.map(chatEntry), ...shownTmux];
  return {
    // Ranked search keeps chat hits first in rank order; terminals follow.
    view: buildSessionControlPlaneView(entries, input.group, input.nativeRanked),
    entryCount: entries.length,
    hiddenIdleShells: input.showIdleShells ? 0 : idle.size,
  };
}
