import {
  NATIVE_WORKSPACE_RESOLVE_PATH_LIMIT,
  type NativeSessionInfo,
  type NativeWorkspaceResolveResult,
} from '@farmslot/protocol';
import type { NativeTimelineEntry } from '@farmslot/protocol/client-cache';
import {
  chatAbsoluteDirectories,
  chatPathBaseDirectories,
  chatRelativePathCandidates,
} from '@farmslot/protocol/t3-links';

import { putCapped } from '../../../utils/capped-map.js';
import type { WorkspaceTarget } from '../native-workspace/workspace-io.js';

/** A message and the three before it name the directories its relative paths are tried under. */
const BASE_MESSAGE_WINDOW = 4;
const KNOWN_LIMIT = 2000;
const MEMO_LIMIT = 500;
/** A path not found is asked again after this long: the agent may have created it since. */
const MISS_RECHECK_MS = 30_000;
/** A request that failed (offline node, reconnect) is retried sooner than a confirmed miss. */
const FAILURE_RETRY_MS = 5_000;
/** Lookups in flight at once, so opening a long history does not fan out across the node. */
const FLUSH_CONCURRENCY = 2;
const NONE: ReadonlyMap<string, string> = new Map();
const MESSAGE_KINDS = new Set<NativeTimelineEntry['kind']>(['user', 'assistant', 'plan']);

/** The session target plus its approval mode, which decides which directories may be searched. */
export type PathLinkTarget = WorkspaceTarget & { approvalMode?: string };

type ResolveRequest = (
  target: WorkspaceTarget,
  paths: string[],
  baseDirs: string[],
) => Promise<NativeWorkspaceResolveResult>;

/** A file, or `null` until `recheckAt` (in flight, not found, or the request failed). */
interface KnownPath {
  file: string | null;
  recheckAt: number;
}

interface PendingGroup {
  key: string;
  target: PathLinkTarget;
  baseDirs: string[];
  paths: Set<string>;
}

interface LookupJob {
  key: string;
  target: PathLinkTarget;
  baseDirs: string[];
  chunk: string[];
}

/**
 * Which relative paths in a conversation are links: each is checked once on the session's node,
 * under the cwd and then under absolute directories named nearby. Until its answer arrives, and
 * when nothing is found, the path stays plain text. A miss is asked again on a render after
 * `MISS_RECHECK_MS`; a failed request schedules its own render once it may be retried.
 */
export class NativePathLinks {
  private readonly known = new Map<string, KnownPath>();
  private readonly pending = new Map<string, PendingGroup>();
  /** One queue for every render, so lookups in flight never exceed `FLUSH_CONCURRENCY`. */
  private readonly queue: LookupJob[] = [];
  private active = 0;
  /** The latest failure retry a render is already scheduled for. */
  private retryAt = 0;
  /**
   * The revision of each lookup group, bumped when its answers arrive: a message's targets are
   * reused until its own group changes or a recheck is due, so other messages are not recomputed.
   */
  private revision = 0;
  private readonly revisions = new Map<string, number>();
  private readonly memo = new Map<
    string,
    { revision: number; recheckAt: number; targets: ReadonlyMap<string, string> }
  >();
  private readonly candidates = new Map<string, string[]>();
  private messagesFor?: readonly NativeTimelineEntry[];
  private messages: NativeTimelineEntry[] = [];
  private positions = new Map<NativeTimelineEntry, number>();
  private readonly directories = new WeakMap<
    NativeTimelineEntry,
    { text: string; dirs: string[] }
  >();

  constructor(
    private readonly resolve: ResolveRequest,
    private readonly changed: () => void,
    private readonly now: () => number = Date.now,
    private readonly schedule: (run: () => void, ms: number) => void = (run, ms) =>
      void setTimeout(run, ms),
  ) {}

  /**
   * Resolved files for the relative paths `text` (part of `entry`) shows, by path as written. The
   * same map is returned until an answer changes it, so an unchanged message is not rendered again.
   */
  targets(
    target: PathLinkTarget,
    timeline: readonly NativeTimelineEntry[],
    entry: NativeTimelineEntry,
    text: string,
  ): ReadonlyMap<string, string> {
    let paths = this.candidates.get(text);
    if (!paths) {
      paths = chatRelativePathCandidates(text);
      putCapped(this.candidates, text, paths, MEMO_LIMIT);
    }
    if (paths.length === 0) return NONE;
    const baseDirs = this.baseDirectories(timeline, entry);
    const group = JSON.stringify([
      target.executionNodeId,
      target.sessionId,
      target.worker?.leaseId ?? '',
      target.approvalMode ?? '',
      baseDirs,
    ]);
    const memoKey = `${group}\0${text}`;
    const memo = this.memo.get(memoKey);
    const now = this.now();
    const revision = this.revisions.get(group) ?? 0;
    if (memo?.revision === revision && now < memo.recheckAt) return memo.targets;
    const found = new Map<string, string>();
    let recheckAt = Infinity;
    for (const path of paths) {
      const key = `${group}\0${path}`;
      const known = this.known.get(key);
      if (known?.file) found.set(path, known.file);
      if (known && (known.file !== null || now < known.recheckAt)) {
        recheckAt = Math.min(recheckAt, known.recheckAt);
        continue;
      }
      // In flight: unresolved until the node answers, which sets when it is asked again.
      putCapped(this.known, key, { file: null, recheckAt: Infinity }, KNOWN_LIMIT);
      let pending = this.pending.get(group);
      if (!pending) {
        pending = { key: group, target, baseDirs, paths: new Set() };
        this.pending.set(group, pending);
        if (this.pending.size === 1) queueMicrotask(() => this.enqueue());
      }
      pending.paths.add(path);
    }
    const targets = memo && sameTargets(memo.targets, found) ? memo.targets : found;
    putCapped(this.memo, memoKey, { revision, recheckAt, targets }, MEMO_LIMIT);
    return targets;
  }

  private baseDirectories(
    timeline: readonly NativeTimelineEntry[],
    entry: NativeTimelineEntry,
  ): string[] {
    if (this.messagesFor !== timeline) {
      this.messagesFor = timeline;
      this.messages = timeline.filter((candidate) => MESSAGE_KINDS.has(candidate.kind));
      this.positions = new Map(this.messages.map((message, index) => [message, index]));
    }
    const position = this.positions.get(entry);
    const window =
      position === undefined
        ? [entry]
        : this.messages.slice(Math.max(0, position - BASE_MESSAGE_WINDOW + 1), position + 1);
    return chatPathBaseDirectories(window.map((message) => this.namedDirectories(message)));
  }

  /** The absolute directories one message names, kept until its text changes. */
  private namedDirectories(message: NativeTimelineEntry): string[] {
    const cached = this.directories.get(message);
    if (cached?.text === message.text) return cached.dirs;
    const dirs = chatAbsoluteDirectories(message.text);
    this.directories.set(message, { text: message.text, dirs });
    return dirs;
  }

  /** Moves this render's paths onto the shared queue and starts workers up to the limit. */
  private enqueue(): void {
    for (const { key, target, baseDirs, paths } of this.pending.values()) {
      const list = [...paths];
      for (let start = 0; start < list.length; start += NATIVE_WORKSPACE_RESOLVE_PATH_LIMIT)
        this.queue.push({
          key,
          target,
          baseDirs,
          chunk: list.slice(start, start + NATIVE_WORKSPACE_RESOLVE_PATH_LIMIT),
        });
    }
    this.pending.clear();
    while (this.active < FLUSH_CONCURRENCY && this.queue.length > 0) void this.work();
  }

  private async work(): Promise<void> {
    this.active += 1;
    for (let job = this.queue.shift(); job; job = this.queue.shift()) {
      const { key, target, baseDirs, chunk } = job;
      // An older native host, an offline node or a refused request cannot check paths: they
      // stay plain text, since a link that cannot open is worse than none, and are retried.
      const resolved = await this.resolve(target, chunk, baseDirs).then(
        (result) => ({ files: result.resolved, retryMs: MISS_RECHECK_MS }),
        () => ({ files: chunk.map(() => null), retryMs: FAILURE_RETRY_MS }),
      );
      const recheckAt = this.now() + resolved.retryMs;
      let linked = false;
      chunk.forEach((path, index) => {
        const file = resolved.files[index] ?? null;
        putCapped(this.known, `${key}\0${path}`, { file, recheckAt }, KNOWN_LIMIT);
        linked ||= file !== null;
      });
      // Every answer sets when its paths are asked again, so its group's messages are recomputed;
      // only a new link renders, as soon as it arrives.
      putCapped(this.revisions, key, ++this.revision, KNOWN_LIMIT);
      if (linked) this.changed();
      // A failure renders again once it is due, so an idle view retries it too. A later failure
      // gets its own render: an earlier one, answered by then, would leave it waiting.
      if (resolved.retryMs === FAILURE_RETRY_MS && recheckAt > this.retryAt) {
        this.retryAt = recheckAt;
        this.schedule(() => this.changed(), FAILURE_RETRY_MS);
      }
    }
    this.active -= 1;
  }
}

function sameTargets(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  return a.size === b.size && [...a].every(([path, file]) => b.get(path) === file);
}

/**
 * The lookup target of a session. Its confirmed approval mode, not the launcher's, keys the
 * answers, so switching Tool approvals in an open conversation asks again.
 */
export function pathLinkTarget(
  session: Pick<NativeSessionInfo, 'id' | 'executionNodeId' | 'approvalMode'>,
  worker: PathLinkTarget['worker'],
): PathLinkTarget {
  return {
    sessionId: session.id,
    executionNodeId: session.executionNodeId,
    worker,
    approvalMode: session.approvalMode,
  };
}
