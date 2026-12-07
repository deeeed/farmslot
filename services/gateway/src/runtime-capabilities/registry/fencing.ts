import {
  hydrateFenceEntries,
  retainFreshFenceEntries,
  type RuntimeCapabilityFenceEntry,
  type RuntimeCapabilityStoreSnapshot,
} from '../store.js';

import type { FenceVerdict, RuntimeCapabilityRegistryOptions } from './types.js';

/** The fence map as the store's entry list, carrying each owner entry's provenance. */
function fenceEntries(
  fenced: ReadonlyMap<string, string>,
  ownCleanup?: ReadonlySet<string>,
): RuntimeCapabilityFenceEntry[] {
  return [...fenced].map(([id, at]) =>
    ownCleanup ? { id, at, viaFamily: !ownCleanup.has(id) } : { id, at },
  );
}

/**
 * Tracks runs and families whose terminal capability cleanup has already run,
 * synchronizing in-memory state with durable snapshot fence entries.
 */
export class TerminalFenceTracker {
  /**
   * Runs whose terminal cleanup has already run. A lease must never be handed to
   * one of them: the run is gone, so nothing would ever release it again.
   */
  private readonly terminatedOwners = new Map<string, string>();
  /**
   * The subset of `terminatedOwners` written by the owner's OWN cleanup.
   *
   * Only a durable replay retires one of these. Everything else in the map was
   * written by a family sweep over someone else's cleanup, and yields to a run
   * the store still vouches for as live.
   */
  private readonly ownCleanupOwners = new Set<string>();
  /** Families whose terminal cleanup has run; siblings must not reacquire. */
  private readonly terminatedFamilies = new Map<string, string>();

  hydrateFromSnapshot(snapshot: RuntimeCapabilityStoreSnapshot, loadedAt: string): void {
    for (const entry of hydrateFenceEntries(
      snapshot.terminalOwnerEntries,
      snapshot.terminalOwners,
      loadedAt,
    )) {
      this.terminatedOwners.set(entry.id, entry.at);
      // Absent provenance reads as sweep-written: see the field's comment.
      if (entry.viaFamily === false) this.ownCleanupOwners.add(entry.id);
    }
    for (const entry of hydrateFenceEntries(
      snapshot.terminalFamilyEntries,
      snapshot.terminalFamilies,
      loadedAt,
    )) {
      this.terminatedFamilies.set(entry.id, entry.at);
    }
  }

  /**
   * Retire expired fence entries from the IN-MEMORY maps on the same age rule
   * the store's compaction applies to disk.
   *
   * Compaction alone left the two disagreeing: an entry past the TTL vanished
   * from the file while `acquire` kept refusing on the copy this process still
   * held, so the fence only actually expired at the next restart. Run on the
   * write path, so memory and disk retire together.
   */
  pruneExpired(nowMs: number): void {
    for (const fenced of [this.terminatedOwners, this.terminatedFamilies]) {
      const fresh = new Set(
        retainFreshFenceEntries(fenceEntries(fenced), nowMs).map((entry) => entry.id),
      );
      for (const id of fenced.keys()) {
        if (fresh.has(id)) continue;
        fenced.delete(id);
        if (fenced === this.terminatedOwners) this.ownCleanupOwners.delete(id);
      }
    }
  }

  syncToSnapshot(
    snapshot: RuntimeCapabilityStoreSnapshot,
    nowMs: number,
    options: Pick<RuntimeCapabilityRegistryOptions, 'isTerminalOwner' | 'recoveryStartedAtForRun'>,
  ): void {
    this.pruneExpired(nowMs);
    for (const [ownerRunId, at] of this.terminatedOwners) {
      if (this.recoveredAfterCleanup(ownerRunId, at, options)) {
        this.terminatedOwners.delete(ownerRunId);
        this.ownCleanupOwners.delete(ownerRunId);
      }
    }
    snapshot.terminalOwnerEntries = fenceEntries(this.terminatedOwners, this.ownCleanupOwners);
    snapshot.terminalFamilyEntries = fenceEntries(this.terminatedFamilies);
    // The legacy count-bounded keys were folded into the entry lists at load;
    // rewriting them would resurrect the bound the entries replaced.
    snapshot.terminalOwners = undefined;
    snapshot.terminalFamilies = undefined;
  }

  // No count bound on either: entries retire by AGE in the store. A count bound
  // evicted the oldest owners, which are exactly the ones whose run records
  // archiving has already deleted, so the run-store fallback meant to cover
  // eviction was blind precisely where eviction bit.
  fenceOwner(ownerRunId: string, timestamp: string, viaFamily = false): void {
    this.terminatedOwners.set(ownerRunId, timestamp);
    // Own cleanup is the stronger claim and outranks a later sweep: once a run
    // has had its own, only a durable replay retires it.
    if (!viaFamily) this.ownCleanupOwners.add(ownerRunId);
  }

  fenceFamily(familyId: string, timestamp: string): void {
    this.terminatedFamilies.set(familyId, timestamp);
  }

  recoveredAfterCleanup(
    ownerRunId: string,
    at: string,
    options: Pick<RuntimeCapabilityRegistryOptions, 'isTerminalOwner' | 'recoveryStartedAtForRun'>,
  ): boolean {
    if (options.isTerminalOwner?.(ownerRunId) !== false) return false;
    const recoveredAt = options.recoveryStartedAtForRun?.(ownerRunId);
    return recoveredAt !== undefined && recoveredAt > Date.parse(at);
  }

  /**
   * Whether this owner has already had its terminal capability cleanup.
   *
   * Two sources, and the second is the one that makes the fence hold. The sets
   * are a bounded fast path — they survive restart now because `persist` writes
   * them, but they still evict — so an owner that fell out of them is checked
   * against the run store, which knows from terminal status and persisted
   * posture and never forgets.
   */
  isFencedOwner(
    ownerRunId: string,
    familyId: string | undefined,
    options: Pick<
      RuntimeCapabilityRegistryOptions,
      'isTerminalOwner' | 'isLiveOwner' | 'recoveryStartedAtForRun'
    >,
  ): boolean {
    return this.fenceVerdict(ownerRunId, familyId, options) !== null;
  }

  /**
   * Which half of the fence refuses this acquire, or null when neither does.
   *
   * Returned rather than collapsed to a boolean so the refusal can say what is
   * actually true. The message used to claim the requesting run had already had
   * its own terminal cleanup even when it was a live sibling refused by the
   * family fence, which sent operators looking for a cleanup that never
   * happened.
   */
  fenceVerdict(
    ownerRunId: string,
    familyId: string | undefined,
    options: Pick<
      RuntimeCapabilityRegistryOptions,
      'isTerminalOwner' | 'isLiveOwner' | 'recoveryStartedAtForRun'
    >,
  ): FenceVerdict | null {
    const ownerCleanupAt = this.terminatedOwners.get(ownerRunId);
    if (
      ownerCleanupAt &&
      !this.recoveredAfterCleanup(ownerRunId, ownerCleanupAt, options) &&
      // A SWEEP-written entry is one a sibling's cleanup put on a run that
      // never ended — the same incident, one scope up, and entries like it are
      // already on disk from before this fix. It yields to a run the store
      // vouches for as live. An entry the run's OWN cleanup wrote never yields
      // here: posture is overwritable (a terminal reconcile followed by an
      // active one would otherwise retire the fence), and a durable replay is
      // what that contract requires.
      (this.ownCleanupOwners.has(ownerRunId) || options.isLiveOwner?.(ownerRunId) !== true)
    ) {
      return { scope: 'owner', id: ownerRunId };
    }
    // The owner predicate is a SUPPLEMENT, not the authority: it answers for a
    // run the store still has, and the durable entries answer for the rest.
    // Correct at owner scope because a terminal run must never reacquire under
    // its own id, whatever its cleanup history.
    if (options.isTerminalOwner?.(ownerRunId) === true) {
      return { scope: 'owner', id: ownerRunId };
    }
    if (familyId === undefined) return null;
    // Family scope has NO run-store equivalent, deliberately. Asking whether any
    // member is terminal fenced live children: a CI-watch chain's follow-up run
    // shares its parent's family, so the parent reaching `done` refused its own
    // child at PREPARE. Only a family-scope cleanup writes this, and only that
    // is read back.
    const familyCleanupAt = this.terminatedFamilies.get(familyId);
    // Replay revives only this owner, never every sibling in its family.
    if (familyCleanupAt && !this.recoveredAfterCleanup(ownerRunId, familyCleanupAt, options)) {
      // A sibling the run store vouches for as STILL RUNNING is not what this
      // fence is for. One comparison run closing used to leave every live
      // sibling unable to acquire anything for the fence's 90-day TTL, with no
      // supported way back: replay is the only thing that retires an entry, and
      // replaying a live run supersedes the decision it is holding. Liveness is
      // asked here, at acquire time, so the answer is the current one — and an
      // owner the store cannot vouch for (evicted, archived, unknown) still
      // reads as not live and is still refused.
      if (options.isLiveOwner?.(ownerRunId) !== true) {
        return { scope: 'family', id: familyId };
      }
      return null;
    }
    return null;
  }
}

/**
 * One liveness answer per owner for the whole of one release pass.
 *
 * Asked once and reused: the release awaits provider actions, and a status
 * that changes in that window (an operator pausing a sibling mid-cleanup)
 * must not make the read-back fence an owner whose lease this pass
 * deliberately left acquired.
 */
export function liveOwnerPredicate(
  inScope: (runId: string) => boolean,
  isLiveOwner?: (runId: string) => boolean,
): (runId: string) => boolean {
  const answers = new Map<string, boolean>();
  return (runId: string): boolean => {
    let answer = answers.get(runId);
    if (answer === undefined) {
      answer = inScope(runId) && isLiveOwner?.(runId) === true;
      answers.set(runId, answer);
    }
    return answer;
  };
}
