import {
  NATIVE_WORKSPACE_RESOLVE_PATH_LIMIT,
  type NativeWorkspaceResolveResult,
} from '@farmslot/protocol';
import type { NativeTimelineEntry } from '@farmslot/protocol/client-cache';
import {
  chatAbsoluteDirectories,
  chatPathBaseDirectories,
  chatRelativePathCandidates,
} from '@farmslot/protocol/t3-links';

import { putCapped } from '../../../utils/markdown.js';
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

/**
 * Which relative paths in a conversation are links: each is checked once on the session's node,
 * under the cwd and then under absolute directories named nearby. Until its answer arrives, and
 * when nothing is found, the path stays plain text; a miss or failed request is asked again later.
 */
export class NativePathLinks {
  private readonly known = new Map<string, KnownPath>();
  private readonly pending = new Map<string, PendingGroup>();
  /** Bumped when answers arrive; a message's targets are reused until then or a recheck is due. */
  private revision = 0;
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
    if (memo?.revision === this.revision && now < memo.recheckAt) return memo.targets;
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
        if (this.pending.size === 1) queueMicrotask(() => void this.flush());
      }
      pending.paths.add(path);
    }
    const targets = memo && sameTargets(memo.targets, found) ? memo.targets : found;
    putCapped(this.memo, memoKey, { revision: this.revision, recheckAt, targets }, MEMO_LIMIT);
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

  private async flush(): Promise<void> {
    const groups = [...this.pending.values()];
    this.pending.clear();
    const jobs = groups.flatMap(({ key, target, baseDirs, paths }) => {
      const list = [...paths];
      const chunks = [];
      for (let start = 0; start < list.length; start += NATIVE_WORKSPACE_RESOLVE_PATH_LIMIT)
        chunks.push({
          key,
          target,
          baseDirs,
          chunk: list.slice(start, start + NATIVE_WORKSPACE_RESOLVE_PATH_LIMIT),
        });
      return chunks;
    });
    let linked = false;
    let next = 0;
    const work = async () => {
      while (next < jobs.length) {
        const { key, target, baseDirs, chunk } = jobs[next++]!;
        // An older native host, an offline node or a refused request cannot check paths: they
        // stay plain text, since a link that cannot open is worse than none, and are retried.
        const resolved = await this.resolve(target, chunk, baseDirs).then(
          (result) => ({ files: result.resolved, retryMs: MISS_RECHECK_MS }),
          () => ({ files: chunk.map(() => null), retryMs: FAILURE_RETRY_MS }),
        );
        const recheckAt = this.now() + resolved.retryMs;
        chunk.forEach((path, index) => {
          const file = resolved.files[index] ?? null;
          putCapped(this.known, `${key}\0${path}`, { file, recheckAt }, KNOWN_LIMIT);
          linked ||= file !== null;
        });
      }
    };
    await Promise.all(Array.from({ length: Math.min(FLUSH_CONCURRENCY, jobs.length) }, work));
    // Every answer sets when its paths are asked again, so messages are recomputed; only a new
    // link renders.
    this.revision += 1;
    if (linked) this.changed();
  }
}

function sameTargets(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  return a.size === b.size && [...a].every(([path, file]) => b.get(path) === file);
}
