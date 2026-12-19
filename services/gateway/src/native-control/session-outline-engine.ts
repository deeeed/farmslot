// Runs chapter refreshes: one at a time per session, only on request, with backoff on failure.
import {
  type NativeSessionEvent,
  type NativeSessionOutline,
  type NativeSessionReadResult,
} from '@farmslot/protocol';
import { nativeTimeline } from '@farmslot/protocol/client-cache';

import { GatewayMethodError } from '../core/method-error.js';

import { nextChapterBatch, parseChapterReply, reopenOutline } from './session-outline.js';
import type { OutlineStore, OutlineTarget, StoredOutline } from './session-outline-store.js';

const PAGE_EVENTS = 500;
/** Events read for one model call; a session with more is titled over several calls. */
const MAX_BATCH_PAGES = 4;
/** Model calls one refresh makes at most. */
const MAX_BATCHES = 5;
const BACKOFF_MS = 10 * 60_000;
const MAX_BACKOFF_MS = 6 * 60 * 60_000;
const ACTIVE_STATES = new Set(['starting', 'waiting', 'running', 'closing']);

export interface OutlineEnginePorts {
  now(): number;
  readPage(
    target: OutlineTarget,
    params: { after?: number; limit: number },
  ): Promise<NativeSessionReadResult>;
  /** Sends one digest to `model` (`provider/model`) and returns its answer. */
  askModel(model: string, prompt: string): Promise<string>;
  publish(target: OutlineTarget): void;
}

const targetKey = (target: OutlineTarget) =>
  JSON.stringify([target.owner, target.executionNodeId, target.sessionId]);

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The last failure and its pause, while `model` is the one that failed. */
export function outlineFailure(stored: StoredOutline, model: string) {
  const { error, failures = 0, retryAt, failedModel } = stored;
  return failedModel === model ? { error, failures, retryAt } : { failures: 0 };
}

function withoutFailure(stored: StoredOutline): StoredOutline {
  const { error: _e, failures: _f, retryAt: _r, failedModel: _m, ...rest } = stored;
  return rest;
}

export class OutlineEngine {
  private readonly running = new Map<string, Promise<void>>();

  constructor(
    private readonly store: OutlineStore,
    private readonly ports: OutlineEnginePorts,
  ) {}

  async read(target: OutlineTarget): Promise<StoredOutline & { running: boolean }> {
    return { ...(await this.store.read(target)), running: this.running.has(targetKey(target)) };
  }

  /** Choose this session's model, or null for the operator's own default. */
  async setModel(target: OutlineTarget, model: string | null): Promise<void> {
    await this.store.update(target, (stored) => {
      const { model: _previous, ...rest } = withoutFailure(stored);
      return model ? { ...rest, model } : rest;
    });
    this.ports.publish(target);
  }

  /**
   * Starts a refresh, or joins the one already running. It settles in the background. `choose` is
   * asked before every model call: the model to use, or nothing once chapters were turned off.
   */
  async refresh(target: OutlineTarget, choose: () => Promise<string | undefined>): Promise<void> {
    const key = targetKey(target);
    if (this.running.has(key)) return;
    const model = await choose();
    if (!model)
      throw new GatewayMethodError('INVALID_STATE', 'Model-written chapters are off', {
        userAction: 'turn on model-written chapter titles in chat settings',
      });
    const { retryAt, error } = outlineFailure(await this.store.read(target), model);
    if (retryAt && Date.parse(retryAt) > this.ports.now())
      throw new GatewayMethodError('RATE_LIMITED', `Chapters are paused: ${error ?? ''}`, {
        userAction: 'choose another chapter model, or wait for the next try',
      });
    const { session } = await this.ports.readPage(target, { limit: 1 });
    if (ACTIVE_STATES.has(session.state))
      throw new GatewayMethodError('INVALID_STATE', 'Chapters are written once the turn ends');
    if (this.running.has(key)) return;
    const work = this.run(target, choose)
      .catch((error: unknown) => console.error('[chapters] refresh could not be saved:', error))
      .finally(() => {
        this.running.delete(key);
        this.ports.publish(target);
      });
    this.running.set(key, work);
    this.ports.publish(target);
  }

  /** Settles when the session's current refresh does. */
  settled(target: OutlineTarget): Promise<void> {
    return this.running.get(targetKey(target)) ?? Promise.resolve();
  }

  private async run(
    target: OutlineTarget,
    choose: () => Promise<string | undefined>,
  ): Promise<void> {
    let { outline } = await this.store.read(target);
    let model: string | undefined;
    try {
      for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
        model = await choose();
        if (!model) return;
        const next = await this.titleBatch(target, model, outline);
        if (next.outline) {
          ({ outline } = next);
          // Each batch is kept as soon as it is paid for.
          await this.store.update(target, (stored) => ({ ...withoutFailure(stored), outline }));
        }
        if (next.complete) break;
      }
    } catch (error) {
      const failedModel = model;
      await this.store.update(target, (stored) => {
        const failures = failedModel ? outlineFailure(stored, failedModel).failures : 0;
        const retryMs = Math.min(MAX_BACKOFF_MS, BACKOFF_MS * 2 ** failures);
        return {
          ...stored,
          error: message(error).slice(0, 300),
          ...(failedModel ? { failedModel } : {}),
          failures: failures + 1,
          retryAt: new Date(this.ports.now() + retryMs).toISOString(),
        };
      });
    }
  }

  private async titleBatch(
    target: OutlineTarget,
    model: string,
    previous: NativeSessionOutline | undefined,
    reopen = true,
  ): Promise<{ outline?: NativeSessionOutline; complete: boolean }> {
    const reopened = reopenOutline(previous, reopen);
    let { after } = reopened;
    const events: NativeSessionEvent[] = [];
    let complete = false;
    // Sequences go on when a session is resumed, so what was titled before stays valid.
    for (let page = 0; page < MAX_BATCH_PAGES && !complete; page += 1) {
      const result = await this.ports.readPage(target, { after, limit: PAGE_EVENTS });
      events.push(...result.events);
      complete = !result.hasMore || result.cursor <= after;
      after = result.cursor;
    }
    const entries = nativeTimeline(events);
    const batch = nextChapterBatch(entries, complete);
    const last = batch?.steps.at(-1)?.endSequence ?? 0;
    if (!batch || last <= (previous?.coveredThrough ?? 0)) {
      // The reopened chapter alone fills the read: leave it closed and go on after it.
      return complete || !reopen || !previous
        ? { complete: true }
        : this.titleBatch(target, model, previous, false);
    }
    const next = entries.find(({ key }) => key > last)?.key ?? Infinity;
    // An answer goes on past its entry's key, so the last event counts, not the last entry.
    const through = events.filter(({ sequence }) => sequence < next).at(-1)!.sequence;
    const chapters = parseChapterReply(await this.ports.askModel(model, batch.prompt), batch.steps);
    return {
      complete: complete && next === Infinity,
      outline: {
        coveredThrough: through,
        model,
        updatedAt: new Date(this.ports.now()).toISOString(),
        chapters: [...reopened.kept, ...chapters],
      },
    };
  }
}
