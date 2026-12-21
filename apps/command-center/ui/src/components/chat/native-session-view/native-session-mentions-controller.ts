import type { ReactiveController } from 'lit';

import {
  type ChatSessionMentionIndex,
  chatSessionMentionIndex,
  Methods,
  type NativeSessionInfo,
  type NativeSessionListResult,
} from '@farmslot/protocol';
import { nativeObservationQuery } from '@farmslot/protocol/client-cache';

import { getResourceNativeOwnerId } from '../../../resource-cache.js';
import { observeNativeResource } from '../native-session-observation.js';

import type { NativeSessionViewState } from './native-session-view-state.js';

const NO_SESSIONS: readonly NativeSessionInfo[] = [];
const controllers = new WeakMap<NativeSessionViewState, NativeSessionMentionsController>();

/**
 * The sessions inline code in a view's messages may name. Every live view observes the shared
 * `native.session.list` read (the cache dedupes it), including peeks, sidekicks and worker chats,
 * which load no inventory of their own. A fixture preview names the sessions it lists.
 */
export class NativeSessionMentionsController implements ReactiveController {
  private connected = false;
  private owner?: string;
  private stop?: () => void;
  private index = chatSessionMentionIndex(NO_SESSIONS);

  constructor(private readonly host: NativeSessionViewState) {
    host.addController(this);
    controllers.set(host, this);
  }

  hostConnected(): void {
    this.connected = true;
    this.bind();
  }

  hostUpdate(): void {
    this.bind();
  }

  hostDisconnected(): void {
    // A detached view may still update (teardown clears its state); it must not observe again.
    this.connected = false;
    this.stop?.();
    this.stop = undefined;
  }

  get value(): ChatSessionMentionIndex {
    return this.host.fixture ? chatSessionMentionIndex(this.host.sessions) : this.index;
  }

  private bind(): void {
    if (!this.connected) return;
    const owner = this.host.fixture ? undefined : (getResourceNativeOwnerId() ?? undefined);
    if (owner !== this.owner || (owner && !this.stop)) this.observe(owner);
  }

  private observe(owner: string | undefined): void {
    this.stop?.();
    this.stop = undefined;
    // Another farm owner's sessions never link here.
    if (owner !== this.owner) this.index = chatSessionMentionIndex(NO_SESSIONS);
    this.owner = owner;
    if (!owner) return;
    const query = nativeObservationQuery<NativeSessionListResult>(
      Methods.NATIVE_SESSION_LIST,
      {},
      owner,
    );
    this.stop = observeNativeResource(query, (state) => {
      // A reread in flight keeps the last list, so links do not flicker away.
      if (!state.data) return;
      const next = chatSessionMentionIndex(state.data.sessions);
      if (next.key === this.index.key) return;
      this.index = next;
      this.host.requestUpdate();
    });
  }
}

/** The mention index of the view rendering a message; empty before the view has connected. */
export const chatSessionMentionsOf = (host: NativeSessionViewState): ChatSessionMentionIndex =>
  controllers.get(host)?.value ?? chatSessionMentionIndex(NO_SESSIONS);
