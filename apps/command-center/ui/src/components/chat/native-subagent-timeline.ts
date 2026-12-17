import { html, LitElement, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';

import {
  Methods,
  type NativeSessionEvent,
  type NativeSessionSubagentReadResult,
  type NativeSubagentReadSource,
  type NativeWorkerControlTarget,
} from '@farmslot/protocol';
import { nativeTimeline, type NativeTimelineEntry } from '@farmslot/protocol/client-cache';

import type { NativeSessionApi } from './native-workspace.js';

/** How often a running subagent's transcript is read again while its view is open. */
export const NATIVE_SUBAGENT_POLL_MS = 1_500;
/** Pages read back to back per batch; further batches follow at once while more is available. */
const MAX_PAGES_PER_READ = 8;
/** Projected events a view keeps; older activity stays in the child transcript. */
const MAX_VIEW_EVENTS = 4_000;
const FOLLOW_SLACK_PX = 48;

/**
 * The read error to show: an execution node whose runtime predates subagent reads rejects the
 * method (`METHOD_NOT_FOUND`, or the node's own unknown-method message), which only a node
 * redeploy fixes, so say that and keep the raw error after it.
 */
export function describeSubagentReadError(error: unknown, executionNodeId: string): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof Error ? Reflect.get(error, 'code') : undefined;
  const unsupported =
    code === 'METHOD_NOT_FOUND' ||
    message.includes('Unknown native session method') ||
    message.includes(`Unknown method: ${Methods.NATIVE_SESSION_SUBAGENT_READ}`);
  if (!unsupported) return message;
  return `Node ${executionNodeId} runs an older Farmslot runtime that cannot read subagent conversations. Redeploy it with \`farmslot node deploy ${executionNodeId}\`, then reopen this subagent. (${message})`;
}

export interface NativeSubagentTimelineTarget {
  sessionId: string;
  executionNodeId: string;
  worker?: NativeWorkerControlTarget;
}

/**
 * One subagent's activity, read page by page through `native.session.subagent.read` and drawn
 * with the parent's own entry renderer. It reads every page the host has, in bounded batches, and
 * polls for new rows only while the subagent runs.
 */
@customElement('native-subagent-timeline')
export class NativeSubagentTimelineView extends LitElement {
  @property({ attribute: false }) api?: NativeSessionApi;
  @property({ attribute: false }) target?: NativeSubagentTimelineTarget;
  @property() subagentId = '';
  @property({ type: Boolean }) live = false;
  @property({ attribute: false }) renderEntry?: (
    entry: NativeTimelineEntry,
    toolLive: boolean,
  ) => unknown;
  @state() private events: NativeSessionEvent[] = [];
  @state() private loaded = false;
  @state() private error = '';
  @state() private source?: NativeSubagentReadSource;
  private cursor?: string;
  private entries: NativeTimelineEntry[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private reading = false;
  private revision = 0;
  private follow = true;
  private restart = false;
  private again = false;

  protected override createRenderRoot() {
    return this;
  }

  override disconnectedCallback(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.revision += 1;
    this.reading = false;
    super.disconnectedCallback();
  }

  override connectedCallback(): void {
    super.connectedCallback();
    if (this.hasUpdated) void this.read();
  }

  protected override willUpdate(changed: PropertyValues): void {
    if (changed.has('subagentId') || changed.has('target')) {
      const previous = changed.get('target') as NativeSubagentTimelineTarget | undefined;
      const sameTarget =
        !changed.has('target') ||
        (previous?.sessionId === this.target?.sessionId &&
          previous?.executionNodeId === this.target?.executionNodeId);
      if (!changed.has('subagentId') && sameTarget) return;
      this.revision += 1;
      this.reading = false;
      this.again = false;
      clearTimeout(this.timer);
      this.cursor = undefined;
      this.events = [];
      this.entries = [];
      this.loaded = false;
      this.error = '';
      this.source = undefined;
      this.follow = true;
      this.restart = true;
    }
  }

  protected override updated(changed: PropertyValues): void {
    // A finished subagent is read once more, so its last rows arrive after the final poll.
    if (this.restart || changed.has('live')) {
      this.restart = false;
      void this.read();
    }
    if (changed.has('events') && this.follow) {
      const scroller = this.querySelector<HTMLElement>('.subagent-timeline');
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
    }
  }

  private async read(): Promise<void> {
    const { api, target, subagentId } = this;
    if (!api || !target || !subagentId) return;
    if (this.reading) {
      this.again = true;
      return;
    }
    clearTimeout(this.timer);
    this.reading = true;
    const revision = this.revision;
    let more = false;
    try {
      let events = this.events;
      for (let page = 0; page < MAX_PAGES_PER_READ; page += 1) {
        const result = await api.request<NativeSessionSubagentReadResult>(
          Methods.NATIVE_SESSION_SUBAGENT_READ,
          { ...target, subagentId, ...(this.cursor ? { cursor: this.cursor } : {}) },
        );
        if (revision !== this.revision) return;
        events = result.reset ? result.events : events.concat(result.events);
        this.cursor = result.cursor;
        this.source = result.source;
        more = result.hasMore;
        if (!more) break;
      }
      if (events.length > MAX_VIEW_EVENTS) events = events.slice(-MAX_VIEW_EVENTS);
      if (events !== this.events) this.events = events;
      this.error = '';
    } catch (error) {
      if (revision !== this.revision) return;
      this.error = describeSubagentReadError(error, target.executionNodeId);
    } finally {
      if (revision === this.revision) {
        this.reading = false;
        if (!more || this.error) this.loaded = true;
        if ((this.again || (more && !this.error)) && this.isConnected) {
          this.again = false;
          // The next batch yields to rendering first, so a long history paints as it arrives.
          this.timer = setTimeout(() => void this.read(), 0);
        } else if (this.live && this.isConnected)
          this.timer = setTimeout(() => void this.read(), NATIVE_SUBAGENT_POLL_MS);
      }
    }
  }

  override render() {
    this.entries = nativeTimeline(this.events, this.entries, { includeThinking: true });
    const entries = this.entries;
    return html`<div
      class="timeline subagent-timeline"
      aria-label="Subagent conversation"
      data-testid="native-subagent-timeline"
      @scroll=${(event: Event) => {
        const el = event.currentTarget as HTMLElement;
        this.follow = el.scrollHeight - el.scrollTop - el.clientHeight < FOLLOW_SLACK_PX;
      }}
      @cm-mermaid-layout=${(event: Event) => {
        const el = event.currentTarget as HTMLElement | null;
        if (this.follow && el) el.scrollTop = el.scrollHeight;
      }}
    >
      ${this.source === 'parent'
        ? html`<p class="meta" data-testid="native-subagent-parent-source">
            This runner did not report the subagent's own conversation. Showing what the parent
            recorded for it.
          </p>`
        : nothing}
      ${repeat(
        entries,
        (entry) => entry.key,
        (entry) =>
          this.renderEntry?.(
            entry,
            this.live && entry.kind === 'tool' && entry.event.type === 'tool.started',
          ),
      )}
      ${this.error
        ? html`<p class="error" role="alert" data-testid="native-subagent-timeline-error">
            ${this.error}
          </p>`
        : nothing}
      ${!entries.length && !this.error
        ? html`<p class="empty">
            ${this.loaded ? 'No subagent activity recorded yet.' : 'Loading subagent activity…'}
          </p>`
        : nothing}
    </div>`;
  }
}
