import { html, LitElement, nothing, type PropertyValues, type TemplateResult } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  deriveNativeSessionActivity,
  formatNativeActivityElapsed,
  type NativeActivityQueued,
  type NativeActivityRequest,
  type NativeActivityTool,
  type NativeActivityWatch,
  type NativeSessionActivity,
} from '@farmslot/protocol';
import { canSteerAllQueuedFollowUps } from '@farmslot/protocol/native-session-models/queued-followups';

import { colors, fonts } from '../../styles/theme-tokens.js';

import type { NativeActivityPanel } from './native-session-liveness-ui.js';

const TICK_MS = 1_000;
const EDGE_PX = 8;
const MAX_WIDTH_PX = 460;

const DRAWER_STYLE = html`<style>
  .activity-drawer {
    position: fixed;
    top: var(--activity-top, 56px);
    left: var(--activity-left, 8px);
    z-index: 40;
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    gap: 10px;
    width: var(--activity-width, ${MAX_WIDTH_PX}px);
    max-height: calc(100vh - var(--activity-top, 56px) - 12px);
    padding: 10px 12px;
    overflow-x: hidden;
    overflow-y: auto;
    border: 1px solid ${colors.bgCardHover};
    border-radius: 10px;
    background: ${colors.bgSurface};
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.6);
    color: ${colors.textPrimary};
    font-size: ${fonts.sizeSm};
    white-space: normal;
    text-align: left;
  }
  @media (max-width: 640px) {
    .activity-drawer {
      top: auto;
      right: 0;
      bottom: 0;
      left: 0;
      width: 100%;
      max-height: 75vh;
      border-radius: 12px 12px 0 0;
    }
  }
  .activity-head,
  .activity-row-head,
  .activity-section-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 6px 8px;
  }
  .activity-section h4 {
    margin: 0;
    font-size: ${fonts.sizeSm};
    color: ${colors.textSecondary};
  }
  .activity-row {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
    margin-top: 6px;
    padding: 6px 8px;
    border: 1px solid ${colors.bgCardHover};
    border-radius: 6px;
  }
  .activity-row[data-kind='request'] {
    border-color: ${colors.statusWarn};
  }
  .activity-row strong,
  .activity-text {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .activity-muted {
    color: ${colors.textMuted};
    font-variant-numeric: tabular-nums;
  }
  .activity-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .activity-actions button,
  .activity-head button,
  .activity-section-head button {
    padding: 2px 8px;
    font-size: ${fonts.sizeXs};
  }
  .activity-drawer pre {
    margin: 0;
    max-height: 180px;
    padding: 6px 8px;
    overflow: auto;
    border-radius: 4px;
    background: ${colors.bgInput};
    font-family: ${fonts.mono};
    font-size: 11px;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
</style>`;

function ageSince(iso: string | undefined, nowMs: number): string {
  const at = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(at) ? formatNativeActivityElapsed(nowMs - at) : '';
}

/**
 * Live Activity drawer: what the selected session is running, waiting on, has queued and has
 * scheduled, with 1-click Interrupt, Steer, Cancel queued and Cancel watch. Loaded on first open
 * of the liveness pill; ages tick locally each second without re-deriving the model.
 */
@customElement('native-session-activity-drawer')
export class NativeSessionActivityDrawer extends LitElement {
  @property({ attribute: false }) panel?: NativeActivityPanel;
  /** The pill element; clicks inside it are not outside clicks, and the drawer opens below it. */
  @property({ attribute: false }) anchor?: HTMLElement;
  @state() private now = Date.now();
  @state() private position = '';
  private model?: { input: NativeActivityPanel['input']; value: NativeSessionActivity };
  private timer?: ReturnType<typeof setInterval>;

  private readonly onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    this.close(true);
  };
  private readonly onPointerDown = (event: PointerEvent) => {
    const path = event.composedPath();
    if (!path.includes(this) && !(this.anchor && path.includes(this.anchor))) this.close(false);
  };
  private readonly onResize = () => this.place();

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback(): void {
    super.connectedCallback();
    document.addEventListener('keydown', this.onKeyDown, true);
    document.addEventListener('pointerdown', this.onPointerDown, true);
    window.addEventListener('resize', this.onResize);
    this.timer = setInterval(() => {
      this.now = Date.now();
    }, TICK_MS);
    this.place();
  }

  override disconnectedCallback(): void {
    document.removeEventListener('keydown', this.onKeyDown, true);
    document.removeEventListener('pointerdown', this.onPointerDown, true);
    window.removeEventListener('resize', this.onResize);
    clearInterval(this.timer);
    this.timer = undefined;
    super.disconnectedCallback();
  }

  protected override updated(changed: PropertyValues<this>): void {
    if (changed.has('anchor')) this.place();
  }

  /** Below the pill, clamped inside the viewport; narrow screens use the bottom-sheet CSS. */
  private place(): void {
    const rect = this.anchor?.getBoundingClientRect();
    if (!rect) return;
    const viewport = document.documentElement.clientWidth || window.innerWidth;
    const width = Math.max(0, Math.min(MAX_WIDTH_PX, viewport - EDGE_PX * 2));
    const left = Math.min(Math.max(EDGE_PX, rect.left), viewport - width - EDGE_PX);
    this.position = `--activity-top:${Math.round(rect.bottom + 6)}px;--activity-left:${Math.round(
      Math.max(EDGE_PX, left),
    )}px;--activity-width:${Math.round(width)}px`;
  }

  private close(restoreFocus: boolean): void {
    this.dispatchEvent(new CustomEvent('close', { detail: { restoreFocus } }));
  }

  private activity(panel: NativeActivityPanel): NativeSessionActivity {
    if (this.model?.input !== panel.input) {
      this.model = { input: panel.input, value: deriveNativeSessionActivity(panel.input) };
    }
    return this.model.value;
  }

  private renderTool(tool: NativeActivityTool): TemplateResult {
    return html`<article
      class="activity-row"
      data-testid="native-activity-tool"
      data-key=${tool.key}
    >
      <div class="activity-row-head">
        <strong>${tool.title || tool.name}</strong>
        <span class="activity-muted">${ageSince(tool.startedAt, this.now)}</span>
      </div>
      ${tool.command
        ? html`<pre data-testid="native-activity-command">${tool.command}</pre>`
        : nothing}
      ${tool.outputTail
        ? html`${tool.hiddenOutputLines
              ? html`<span class="activity-muted"
                  >${tool.hiddenOutputLines} earlier output lines hidden</span
                >`
              : nothing}
            <pre data-testid="native-activity-output">${tool.outputTail}</pre>`
        : nothing}
    </article>`;
  }

  private renderRequest(request: NativeActivityRequest): TemplateResult {
    return html`<article
      class="activity-row"
      data-kind="request"
      data-testid="native-activity-request"
      data-request-id=${request.id}
    >
      <div class="activity-row-head">
        <strong>${request.kind === 'question' ? 'Question' : 'Approval'}: ${request.title}</strong>
        <span class="activity-muted">${ageSince(request.requestedAt, this.now)}</span>
      </div>
      ${request.detail ? html`<span class="activity-text">${request.detail}</span>` : nothing}
      ${request.command ? html`<pre>${request.command}</pre>` : nothing}
      <span class="activity-muted">Answer it in the composer below.</span>
    </article>`;
  }

  private renderQueued(panel: NativeActivityPanel, item: NativeActivityQueued): TemplateResult {
    const disabled = panel.controlsDisabled;
    return html`<article
      class="activity-row"
      data-testid="native-activity-queued"
      data-command-id=${item.commandId}
    >
      <span class="activity-text">${item.preview}</span>
      <span class="activity-muted">${item.blockedBy}</span>
      <div class="activity-actions">
        ${item.steerable && panel.canInterrupt
          ? html`<button
              type="button"
              data-testid="native-activity-steer"
              title="Interrupt the running turn so this message runs now"
              ?disabled=${disabled}
              @click=${() => panel.steer(item)}
            >
              Steer now
            </button>`
          : nothing}
        ${item.cancelable
          ? html`<button
              type="button"
              data-testid="native-activity-cancel-queued"
              ?disabled=${disabled}
              @click=${() => panel.cancelQueued(item)}
            >
              Cancel
            </button>`
          : nothing}
      </div>
    </article>`;
  }

  private renderWatch(panel: NativeActivityPanel, watch: NativeActivityWatch): TemplateResult {
    const dueAt = watch.nextFireAt ? Date.parse(watch.nextFireAt) : NaN;
    return html`<article
      class="activity-row"
      data-testid="native-activity-watch"
      data-watch-id=${watch.id}
    >
      <div class="activity-row-head">
        <strong>${watch.label}</strong>
        ${Number.isFinite(dueAt)
          ? html`<span class="activity-muted"
              >due in ${formatNativeActivityElapsed(dueAt - this.now)}</span
            >`
          : nothing}
      </div>
      ${watch.summary !== watch.label
        ? html`<span class="activity-muted activity-text">${watch.summary}</span>`
        : nothing}
      <div class="activity-actions">
        <button
          type="button"
          data-testid="native-activity-cancel-watch"
          @click=${() => panel.cancelWatch(watch.id)}
        >
          Cancel watch
        </button>
      </div>
    </article>`;
  }

  private section(
    id: string,
    title: string,
    rows: readonly TemplateResult[],
    extra: TemplateResult | typeof nothing = nothing,
  ) {
    if (!rows.length && extra === nothing) return nothing;
    return html`<section class="activity-section" data-testid=${`native-activity-section-${id}`}>
      <div class="activity-section-head">
        <h4>${title} (${rows.length})</h4>
        ${extra}
      </div>
      ${rows}
    </section>`;
  }

  private renderQueuedSection(panel: NativeActivityPanel, queued: readonly NativeActivityQueued[]) {
    const steerAll = canSteerAllQueuedFollowUps(
      panel.input.session,
      queued,
      panel.input.pendingRequests,
    )
      ? html`<button
          type="button"
          data-testid="native-activity-steer-all"
          ?disabled=${panel.controlsDisabled}
          @click=${() => panel.steerAll(queued)}
        >
          Steer all
        </button>`
      : nothing;
    return this.section(
      'queued',
      'Queued',
      queued.map((item) => this.renderQueued(panel, item)),
      steerAll,
    );
  }

  private renderWatchSection(panel: NativeActivityPanel, watches: readonly NativeActivityWatch[]) {
    const error = panel.watchError
      ? html`<span class="activity-muted" data-testid="native-activity-watch-error"
          >Watches unavailable: ${panel.watchError}</span
        >`
      : nothing;
    return this.section(
      'watches',
      'Watches',
      watches.map((watch) => this.renderWatch(panel, watch)),
      error,
    );
  }

  override render() {
    const panel = this.panel;
    if (!panel) return nothing;
    const activity = this.activity(panel);
    const idle =
      !activity.inFlightTools.length &&
      !activity.pendingRequests.length &&
      !activity.queuedCommands.length &&
      !activity.activeWatches.length;
    return html`${DRAWER_STYLE}
      <aside
        class="activity-drawer"
        role="dialog"
        aria-label="Live activity"
        data-testid="native-session-activity-drawer"
        style=${this.position}
      >
        <div class="activity-head">
          <strong>Live activity</strong>
          <span class="activity-muted">${activity.pill.label || 'Nothing in flight'}</span>
          <span class="activity-actions">
            ${panel.canInterrupt
              ? html`<button
                  type="button"
                  data-testid="native-activity-interrupt"
                  ?disabled=${panel.controlsDisabled}
                  @click=${() => panel.interrupt()}
                >
                  Interrupt
                </button>`
              : nothing}
            <button
              type="button"
              data-testid="native-activity-close"
              @click=${() => this.close(true)}
            >
              Close
            </button>
          </span>
        </div>
        ${idle
          ? html`<span class="activity-muted" data-testid="native-activity-empty"
              >No tools running, nothing queued and no active watches.</span
            >`
          : nothing}
        ${this.section(
          'tools',
          'Running',
          activity.inFlightTools.map((tool) => this.renderTool(tool)),
        )}
        ${this.section(
          'requests',
          'Waiting on you',
          activity.pendingRequests.map((request) => this.renderRequest(request)),
        )}
        ${this.renderQueuedSection(panel, activity.queuedCommands)}
        ${this.renderWatchSection(panel, activity.activeWatches)}
      </aside>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'native-session-activity-drawer': NativeSessionActivityDrawer;
  }
}
