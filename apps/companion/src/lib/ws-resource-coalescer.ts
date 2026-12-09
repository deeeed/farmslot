import type { ResourceChangedPayload, ResourceChangeEntry } from '@farmslot/protocol';
import { resourceKeyId } from '@farmslot/protocol/client-cache';

/**
 * Coalesces rapid `resource.changed` WebSocket bursts into a single frame-paced emission
 * while preserving strict wire ordering:
 * - Any invalid payload (`version !== 1` or non-integer revision) flushes immediately so
 *   protocol resync/error guards fire without delay.
 * - Switching `epoch` flushes the prior epoch's batch first.
 * - Callers flush synchronously before delivering any `res` frame or non-coalesced event.
 */
export const DEFAULT_RESOURCE_CHANGE_COALESCE_MS = 16;

interface PendingBatch {
  epoch: string;
  entries: Map<string, ResourceChangeEntry>;
}

function isCoalesceablePayload(payload: unknown): payload is ResourceChangedPayload {
  if (!payload || typeof payload !== 'object') return false;
  const candidate = payload as Partial<ResourceChangedPayload>;
  if (candidate.version !== 1 || typeof candidate.epoch !== 'string') return false;
  if (!Array.isArray(candidate.changes)) return false;
  for (const change of candidate.changes) {
    if (
      !change ||
      typeof change !== 'object' ||
      !change.key ||
      !Number.isSafeInteger(change.revision) ||
      change.revision < 0
    ) {
      return false;
    }
  }
  return true;
}

function mergeChangeEntry(
  existing: ResourceChangeEntry | undefined,
  incoming: ResourceChangeEntry,
): ResourceChangeEntry {
  if (!existing) return incoming;
  if (incoming.revision < existing.revision) return existing;
  if (incoming.revision === existing.revision) {
    const membershipRevision =
      incoming.membershipRevision !== undefined && existing.membershipRevision !== undefined
        ? Math.max(existing.membershipRevision, incoming.membershipRevision)
        : (incoming.membershipRevision ?? existing.membershipRevision);
    return {
      ...existing,
      ...incoming,
      ...(membershipRevision !== undefined ? { membershipRevision } : {}),
    };
  }
  const membershipRevision =
    incoming.membershipRevision !== undefined && existing.membershipRevision !== undefined
      ? Math.max(existing.membershipRevision, incoming.membershipRevision)
      : (incoming.membershipRevision ?? existing.membershipRevision);
  return membershipRevision !== undefined ? { ...incoming, membershipRevision } : incoming;
}

export class WsResourceChangeCoalescer {
  private pending: PendingBatch | null = null;
  private microtaskScheduled = false;
  private cooldownTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly emit: (payload: unknown) => void,
    private readonly windowMs = DEFAULT_RESOURCE_CHANGE_COALESCE_MS,
  ) {}

  enqueue(payload: unknown): void {
    if (!isCoalesceablePayload(payload)) {
      this.flush();
      this.emit(payload);
      return;
    }
    if (this.pending && this.pending.epoch !== payload.epoch) {
      this.flush();
    }
    if (!this.pending) {
      this.pending = { epoch: payload.epoch, entries: new Map() };
    }
    for (const change of payload.changes) {
      const id = resourceKeyId(change.key);
      this.pending.entries.set(id, mergeChangeEntry(this.pending.entries.get(id), change));
    }
    // Leading-edge microtask when idle: single quiet events deliver on the microtask turn
    // (0ms latency) while synchronous same-tick bursts merge into 1 emission. Follow-up
    // frames arriving within `windowMs` coalesce into a single trailing emission.
    if (this.cooldownTimer === null && !this.microtaskScheduled) {
      this.microtaskScheduled = true;
      queueMicrotask(() => {
        this.microtaskScheduled = false;
        if (!this.pending) return;
        this.emitPendingAndCooldown();
      });
    }
  }

  private emitPendingAndCooldown(): void {
    const batch = this.pending;
    if (!batch) return;
    this.pending = null;
    if (this.cooldownTimer !== null) clearTimeout(this.cooldownTimer);
    this.cooldownTimer = setTimeout(() => {
      this.cooldownTimer = null;
      if (this.pending) this.emitPendingAndCooldown();
    }, this.windowMs);
    this.cooldownTimer.unref?.();
    const payload: ResourceChangedPayload = {
      version: 1,
      epoch: batch.epoch,
      changes: [...batch.entries.values()],
    };
    this.emit(payload);
  }

  flush(): void {
    if (this.cooldownTimer !== null) {
      clearTimeout(this.cooldownTimer);
      this.cooldownTimer = null;
    }
    const batch = this.pending;
    if (!batch) return;
    this.pending = null;
    const payload: ResourceChangedPayload = {
      version: 1,
      epoch: batch.epoch,
      changes: [...batch.entries.values()],
    };
    this.emit(payload);
  }

  clear(): void {
    if (this.cooldownTimer !== null) {
      clearTimeout(this.cooldownTimer);
      this.cooldownTimer = null;
    }
    this.pending = null;
  }
}
