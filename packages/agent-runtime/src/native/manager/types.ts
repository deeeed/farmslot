import type {
  NativeChatAttachmentInput,
  NativeCommandReceipt,
  NativeFilesRestoredData,
  NativeSessionAdvertisedCommand,
  NativeSessionAnalyticsAccumulator,
  NativeSessionEvent,
  NativeSessionInfo,
  NativeSessionResponse,
  NativeTurnChanges,
} from '@farmslot/protocol';

import type { NativeAttachmentStore } from '../attachments.js';
import type { NativeCheckpoints } from '../checkpoint.js';
import type { NativeConversationJournal } from '../conversation.js';
import type { ProcessIdentity } from '../process-tree.js';
import type { ProcessMetadataCache } from '../storage.js';
import type { NativeAdapterSession } from '../types.js';
import type { NativeWorkerHistory } from '../worker-history.js';

import { releaseSpentInput } from './command-receipts.js';

export const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** How long an idle-runner upgrade fence holds without the stop that should follow it. */
export const IDLE_RUNNER_FENCE_MS = Number(process.env.FARMSLOT_NATIVE_IDLE_FENCE_MS) || 60_000;

export function isEndedState(state: NativeSessionInfo['state']): boolean {
  return state === 'closed' || state === 'failed';
}

/** The one way a session becomes `closed`, so `closedAt` is when it did. Closing again keeps it. */
export function markClosed(info: NativeSessionInfo): void {
  if (info.state === 'closed') return;
  info.state = 'closed';
  info.closedAt = new Date().toISOString();
}

export function markFailed(info: NativeSessionInfo): void {
  info.state = 'failed';
  delete info.closedAt;
}

export function isSettledState(info: NativeSessionInfo, pendingCount: number): boolean {
  return isEndedState(info.state) && info.processStopped === true && pendingCount === 0;
}

export interface StoredCommand extends NativeCommandReceipt {
  /** Emptied once the input is spent; `inputDigest` then identifies it. */
  text: string;
  attachments?: NativeChatAttachmentInput[];
  /** Digest of a released `text` and `attachments`, for idempotent retries. */
  inputDigest?: string;
  leaseId?: string;
  /** When the command entered the queue; absent on older journals. */
  queuedAt?: string;
  /** The runner's own word on whether the failed turn met a usage limit; absent when it gave none. */
  usageLimited?: boolean;
}

/**
 * Keep idempotency for the full journal and bound the receipt window returned by reads. Commands
 * older than the window keep only a digest of their input once it is spent.
 */
export class NativeCommandReceipts extends Map<string, StoredCommand> {
  private readonly recent = new Map<string, StoredCommand>();
  private readonly queued = new Map<string, StoredCommand>();
  private readonly lookup = (commandId: string) => this.get(commandId);

  updateQueue(command: StoredCommand): void {
    if (command.queued && !command.submitted && command.state === 'pending')
      this.queued.set(command.commandId, command);
    else this.queued.delete(command.commandId);
  }

  /** Put the queue back in the order of `ids`, the queued commands of an earlier copy. */
  restoreQueue(ids: readonly string[]): void {
    for (const id of ids) {
      const command = this.queued.get(id);
      if (!command) continue;
      this.queued.delete(id);
      this.queued.set(id, command);
    }
  }

  queuedValues(): IterableIterator<StoredCommand> {
    return this.queued.values();
  }

  override set(id: string, command: StoredCommand): this {
    // Updates keep their original insertion order, even after a receipt ages out.
    if (!this.has(id) || this.recent.has(id)) {
      this.recent.set(id, command);
      if (this.recent.size > 100) {
        const oldest = this.recent.entries().next();
        if (!oldest.done) {
          this.recent.delete(oldest.value[0]);
          releaseSpentInput(oldest.value[1], this.lookup);
        }
      }
    } else releaseSpentInput(command, this.lookup);
    this.updateQueue(command);
    return super.set(id, command);
  }

  /**
   * Release a command older than the window whose input became spent by an in-place transition
   * (completion, cancellation, or the steer it merged into completing) rather than a `set`.
   */
  releaseIfAged(command: StoredCommand): void {
    if (!this.recent.has(command.commandId)) releaseSpentInput(command, this.lookup);
  }

  recentValues(): IterableIterator<StoredCommand> {
    return this.recent.values();
  }
}

export interface FileRestoreState {
  /** The restore that began writing files and has no `files.restored` event yet. */
  writing?: NativeFilesRestoredData & { changes: NativeTurnChanges };
  /** Restored files the agent has not been told about. */
  untold?: string[];
}

export interface JournalEntry {
  processes?: ProcessIdentity[];
  processesAdded?: ProcessIdentity[];
  info?: NativeSessionInfo;
  context?: Record<string, string>;
  /** Whole each time it changes; empty once nothing is left to do or tell. */
  fileRestore?: FileRestoreState;
  commands?: StoredCommand[];
  pending?: NativeSessionEvent[];
  event?: NativeSessionEvent;
  /** `info` leaves out the unchanged command catalog of the info before it. */
  sameAvailableCommands?: true;
  /** Set by the supervisor when it stopped the runner cleanly with its host. */
  gracefulHostStop?: boolean;
}

export interface EventWindow {
  /** Events before `events[0]`, no longer retained. */
  before: number;
  journal: string;
  /** Encoded size of each retained event, and their total. */
  sizes: number[];
  bytes: number;
}

export interface SessionRecord {
  processes?: ProcessIdentity[];
  workerHistory: NativeWorkerHistory;
  conversations: Map<string, NativeConversationJournal>;
  info: NativeSessionInfo;
  /** The most recent events; `eventWindow.before` earlier ones are only in the journal. */
  events: NativeSessionEvent[];
  /** Absent until the first event is retained through `retainEvent`. */
  eventWindow?: EventWindow;
  analytics?: NativeSessionAnalyticsAccumulator;
  adapter?: NativeAdapterSession;
  startup?: Promise<NativeAdapterSession>;
  startupAbort?: AbortController;
  /** The adapter reported its session closed: it cleans up nothing more, confirmed or not. */
  adapterEnded?: boolean;
  /** Whether a detached group that only the process owner remembers still exists. */
  detachedGroupsAlive?: (observations?: ProcessMetadataCache) => boolean;
  /** Closed after it had ended, so a start still reporting its failure does not undo that. */
  closedAfterEnd?: boolean;
  /** True when the last persisted record was stopped cleanly with its host. */
  gracefulHostStop?: boolean;
  /** An uncertain initial journal write cannot become a successful retry in this host. */
  reservationError?: Error;
  workerLeaseError?: Error;
  // Retain receipts for the session lifetime so old command IDs stay idempotent.
  commands: NativeCommandReceipts;
  pendingRequests: Map<string, NativeSessionEvent>;
  /** Commands steered into the running turn; they settle with it. */
  steering?: Set<string>;
  context: Record<string, string>;
  fileRestore?: FileRestoreState;
  discoveredSkills?: NativeSessionAdvertisedCommand[];
  sending: boolean;
  configuring?: boolean;
  compacting?: string;
  /** A read-only checkout: no checkpoints. */
  readOnlyCheckout?: boolean;
  /** Git checkpoints around each turn, or none (no Git working tree); opened when first needed. */
  checkpoints?: Promise<NativeCheckpoints | undefined>;
  /** The running turn's checkpoint before it, or why there is none. */
  turnStart?: { commandId: string; from?: string; unavailable?: string };
  /** The last turn's checkpoint after it while it is taken; `abandon` reports it unavailable now. */
  turnEnd?: { done: Promise<void>; abandon(reason: string): void };
  /** Tracks a 413 (`context-too-large`) error observed mid-turn until the turn settles. */
  turnContextTooLarge?: { detail: string };
  /** Start of the running turn's current assistant message; see `turn-report.ts`. */
  turnText?: string;
  /** Commands of the turn's running `gh pr create` calls, by the runner's tool call id. */
  prCreateCalls?: Map<string, string>;
}

export interface PersistedSessionState {
  info?: string;
  context?: string;
  fileRestore?: string;
  pending?: string;
  processes?: ProcessIdentity[];
  commands: Map<string, string>;
  /** The last journaled `availableCommands`, encoded. */
  availableCommands?: string;
}

export interface ManagerState {
  readonly root: string;
  readonly executionNodeId: string;
  readonly sessions: Map<string, SessionRecord>;
  readonly waitingSessions: Set<SessionRecord>;
  readonly attachments: NativeAttachmentStore;
  readonly conversationGeneration: string;
  readonly processObservations: ProcessMetadataCache;
  /** Responses being delivered, by request ID. A resolution outside delivery has no known decision. */
  readonly delivering: Map<string, NativeSessionResponse>;
  readonly persisted: WeakMap<SessionRecord, PersistedSessionState>;
  /** Records whose journal run retention archived; nothing writes their journal again. */
  readonly archived: WeakSet<SessionRecord>;
  /** Journals of settled sessions not yet replayed in this host, by record. */
  readonly dormant: WeakMap<SessionRecord, string>;
  upgradePrepared: boolean;
  /** Lifts the idle-runner fence; cleared when another fence replaces it, so it lifts only its own. */
  idleRunnerFence?: ReturnType<typeof setTimeout>;
  pendingAdmissions: number;
  scheduleQueuedInput: (record: SessionRecord) => void;
}
