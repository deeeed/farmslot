// Live Activity Inspector model: what a native session is doing right now, shared by Command
// Center and Companion. Pure: (session, events, receipts, pending requests, watches, now).
import { applyToolOutputDelta } from '../client-cache/tool-output-delta.js';
import type { NativeCommandReceipt } from '../rpc/native-command-receipt.js';
import type {
  NativeSessionEvent,
  NativeSessionInfo,
  NativeSessionTool,
} from '../rpc/native-session.js';
import {
  describeNativeSessionWatch,
  type NativeSessionWatch,
  type NativeSessionWatchKind,
} from '../rpc/native-session-watches.js';

import {
  type NativeLocalCommand,
  type NativeQueuedFollowUp,
  resolveNativeQueuedFollowUps,
  summarizeNativeQueuedFollowUp,
} from './queued-followups.js';
import { nativeToolLiveTail } from './streaming.js';

export const NATIVE_ACTIVITY_OUTPUT_TAIL_LINES = 12;
export const NATIVE_ACTIVITY_ARGS_MAX_CHARS = 2_000;

export interface NativeActivityTool {
  /** Tool call id, or a synthetic `anon:<n>` key when the runner sent none. */
  key: string;
  name: string;
  title?: string;
  /** Full command line for command tools, else compact JSON of the tool input (bounded). */
  command?: string;
  kind?: NativeSessionTool['kind'];
  startedAt: string;
  elapsedMs: number;
  outputTail?: string;
  /** Lines of output above the tail that are not shown. */
  hiddenOutputLines: number;
}

export interface NativeActivityRequest {
  id: string;
  kind: 'approval' | 'question';
  title: string;
  detail?: string;
  command?: string;
  requestedAt: string;
  elapsedMs: number;
}

export interface NativeActivityQueued extends NativeQueuedFollowUp {
  preview: string;
  /** Why it has not run yet, e.g. `Waits for the running turn (Bash, 4m)`. */
  blockedBy: string;
}

export interface NativeActivityWatch {
  id: string;
  kind: NativeSessionWatchKind;
  label: string;
  summary: string;
  nextFireAt?: string;
  /** Milliseconds until `nextFireAt`, clamped to 0. */
  dueInMs?: number;
  ticks: number;
}

export interface NativeActivityPill {
  /** In-flight tools + open requests + queued follow-ups. */
  activeCount: number;
  watchCount: number;
  /** An open approval or question blocks the session. */
  blocked: boolean;
  /** Compact suffix for the header pill, e.g. `2 active · 1 watch`; empty when nothing to show. */
  label: string;
}

export interface NativeSessionActivity {
  inFlightTools: NativeActivityTool[];
  pendingRequests: NativeActivityRequest[];
  queuedCommands: NativeActivityQueued[];
  activeWatches: NativeActivityWatch[];
  pill: NativeActivityPill;
}

export interface DeriveNativeSessionActivityInput {
  session?: Pick<NativeSessionInfo, 'state' | 'generation' | 'capabilities' | 'workerManaged'>;
  events?: NativeSessionEvent[];
  receipts?: readonly NativeCommandReceipt[];
  pendingRequests?: readonly NativeSessionEvent[];
  watches?: readonly NativeSessionWatch[];
  localCommand?: NativeLocalCommand | readonly NativeLocalCommand[];
  nowMs?: number;
}

interface TrackedTool {
  key: string;
  event: NativeSessionEvent;
  tool: NativeSessionTool;
}

const RESET_TYPES = new Set(['turn.completed', 'session.closed', 'session.started', 'error']);

function toolCallId(event: NativeSessionEvent): string | undefined {
  const nativeId = event.nativeId?.trim();
  if (nativeId) return nativeId;
  const dataId = event.data?.toolCallId;
  return typeof dataId === 'string' && dataId.trim() ? dataId.trim() : undefined;
}

function sameName(a: string | undefined, b: string | undefined): boolean {
  return Boolean(a && b && a.toLowerCase() === b.toLowerCase());
}

function completeTool(inFlight: Map<string, TrackedTool>, event: NativeSessionEvent): void {
  const id = toolCallId(event);
  if (id) {
    inFlight.delete(`id:${id}`);
    return;
  }
  const anon = [...inFlight.values()]
    .reverse()
    .find((entry) => entry.key.startsWith('anon:') && sameName(entry.tool.name, event.tool?.name));
  if (anon) inFlight.delete(anon.key);
}

/** In-flight tools in start order, with live output deltas folded into each tool. */
function trackInFlightTools(events: readonly NativeSessionEvent[]): TrackedTool[] {
  const inFlight = new Map<string, TrackedTool>();
  let anonymous = 0;
  for (const event of events) {
    if (RESET_TYPES.has(event.type)) {
      inFlight.clear();
    } else if (event.type === 'tool.output.delta') {
      const id = toolCallId(event);
      const entry = id ? inFlight.get(`id:${id}`) : undefined;
      const updated = entry && applyToolOutputDelta(entry.tool, event.chunk ?? '');
      if (entry && updated) entry.tool = updated;
    } else if (event.type === 'tool.completed') {
      completeTool(inFlight, event);
    } else if (
      event.tool &&
      (event.type === 'tool.started' || event.tool.status === 'in_progress')
    ) {
      const id = toolCallId(event);
      const key = id ? `id:${id}` : `anon:${anonymous++}`;
      const previous = inFlight.get(key);
      inFlight.set(key, { key, event: previous?.event ?? event, tool: event.tool });
    }
  }
  return [...inFlight.values()];
}

function boundedArgs(input: unknown): string | undefined {
  if (input === undefined || input === null) return undefined;
  let text: string | undefined;
  try {
    text = typeof input === 'string' ? input : JSON.stringify(input);
  } catch {
    // Cyclic or exotic runner input has no printable form; the tool name still shows.
    return undefined;
  }
  if (!text) return undefined;
  return text.length > NATIVE_ACTIVITY_ARGS_MAX_CHARS
    ? `${text.slice(0, NATIVE_ACTIVITY_ARGS_MAX_CHARS - 1)}…`
    : text;
}

function elapsedSince(iso: string, nowMs: number): number {
  const at = Date.parse(iso);
  return Number.isFinite(at) ? Math.max(0, nowMs - at) : 0;
}

function projectTool(entry: TrackedTool, nowMs: number): NativeActivityTool {
  const { tool, event } = entry;
  const tail = nativeToolLiveTail(tool, { maxLines: NATIVE_ACTIVITY_OUTPUT_TAIL_LINES });
  const command = tool.command?.trim() || boundedArgs(tool.input);
  return {
    key: entry.key,
    name: tool.name,
    ...(tool.title ? { title: tool.title } : {}),
    ...(command ? { command } : {}),
    ...(tool.kind ? { kind: tool.kind } : {}),
    startedAt: event.at,
    elapsedMs: elapsedSince(event.at, nowMs),
    ...(tail?.text ? { outputTail: tail.text } : {}),
    hiddenOutputLines: tail?.hiddenLines ?? 0,
  };
}

function projectRequests(
  pending: readonly NativeSessionEvent[],
  nowMs: number,
): NativeActivityRequest[] {
  return pending.flatMap((event) => {
    const request = event.request;
    if (
      !request?.id ||
      event.responseState ||
      (event.type !== 'approval.requested' && event.type !== 'question.requested')
    )
      return [];
    const command = request.tool?.command?.trim();
    return [
      {
        id: request.id,
        kind: event.type === 'question.requested' ? 'question' : 'approval',
        title: request.questions?.[0]?.prompt?.trim() || request.title,
        ...(request.detail ? { detail: request.detail } : {}),
        ...(command ? { command } : {}),
        requestedAt: event.at,
        elapsedMs: elapsedSince(event.at, nowMs),
      } satisfies NativeActivityRequest,
    ];
  });
}

/** Compact age: `12s`, `4m`, `2h 5m`. */
export function formatNativeActivityElapsed(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
}

/** Why a queued follow-up has not been delivered yet. */
export function nativeQueuedBlockingReason(
  state: NativeSessionInfo['state'] | undefined,
  requests: readonly NativeActivityRequest[],
  tools: readonly NativeActivityTool[],
): string {
  if (state === 'closed' || state === 'failed' || state === 'closing')
    return `Session ${state}; it will not run`;
  const request = requests[0];
  if (request) return `Blocked on ${request.kind}: ${request.title}`;
  if (state === 'waiting') return 'Waits for the submitted turn to start';
  if (state === 'starting') return 'Waits for the session to start';
  const tool = tools.at(-1);
  if (state === 'running' && tool)
    return `Waits for the running turn (${tool.name}, ${formatNativeActivityElapsed(tool.elapsedMs)})`;
  if (state === 'running') return 'Waits for the running turn to finish';
  return 'Delivering next';
}

function projectWatches(
  watches: readonly NativeSessionWatch[],
  nowMs: number,
): NativeActivityWatch[] {
  return watches
    .filter((watch) => watch.state === 'active')
    .map((watch) => {
      const due = watch.nextFireAt ? Date.parse(watch.nextFireAt) : NaN;
      return {
        id: watch.id,
        kind: watch.spec.kind,
        label: watch.label ?? describeNativeSessionWatch(watch),
        summary: describeNativeSessionWatch(watch),
        ...(watch.nextFireAt ? { nextFireAt: watch.nextFireAt } : {}),
        ...(Number.isFinite(due) ? { dueInMs: Math.max(0, due - nowMs) } : {}),
        ticks: watch.ticks,
      };
    })
    .sort(
      (a, b) =>
        (a.dueInMs ?? Number.MAX_SAFE_INTEGER) - (b.dueInMs ?? Number.MAX_SAFE_INTEGER) ||
        a.id.localeCompare(b.id),
    );
}

export function summarizeNativeActivityPill(
  counts: Pick<
    NativeSessionActivity,
    'inFlightTools' | 'pendingRequests' | 'queuedCommands' | 'activeWatches'
  >,
): NativeActivityPill {
  const activeCount =
    counts.inFlightTools.length + counts.pendingRequests.length + counts.queuedCommands.length;
  const watchCount = counts.activeWatches.length;
  const parts = [
    activeCount ? `${activeCount} active` : '',
    watchCount ? `${watchCount} ${watchCount === 1 ? 'watch' : 'watches'}` : '',
  ].filter(Boolean);
  return {
    activeCount,
    watchCount,
    blocked: counts.pendingRequests.length > 0,
    label: parts.join(' · '),
  };
}

/** Everything in flight, pending, queued, or scheduled for one session, plus its pill summary. */
export function deriveNativeSessionActivity(
  input: DeriveNativeSessionActivityInput,
): NativeSessionActivity {
  const nowMs = input.nowMs ?? Date.now();
  const events = input.events ?? [];
  const sessionActive =
    input.session?.state === 'running' ||
    input.session?.state === 'waiting' ||
    input.session?.state === 'starting';
  const inFlightTools = sessionActive
    ? trackInFlightTools(events).map((entry) => projectTool(entry, nowMs))
    : [];
  const pendingRequests = projectRequests(input.pendingRequests ?? [], nowMs);
  const queued = resolveNativeQueuedFollowUps({
    session: input.session,
    localCommand: input.localCommand,
    receipts: input.receipts ?? [],
    events,
  });
  const blockedBy = nativeQueuedBlockingReason(
    input.session?.state,
    pendingRequests,
    inFlightTools,
  );
  const queuedCommands = queued.map((item) => ({
    ...item,
    preview: summarizeNativeQueuedFollowUp(item),
    blockedBy,
  }));
  const activeWatches = projectWatches(input.watches ?? [], nowMs);
  const parts = { inFlightTools, pendingRequests, queuedCommands, activeWatches };
  return { ...parts, pill: summarizeNativeActivityPill(parts) };
}
