import {
  css,
  html,
  LitElement,
  nothing,
  type PropertyValues,
  type TemplateResult,
  unsafeCSS,
} from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  deriveNativeSessionActivity,
  type DeriveNativeSessionActivityInput,
  deriveNativeSessionLivenessFromSummary,
  type NativeActivityPill,
  type NativeActivityQueued,
  type NativeSessionInfo,
  type NativeSessionLiveness,
  type NativeSessionLivenessSummary,
} from '@farmslot/protocol';
import type { NativeQueuedFollowUp } from '@farmslot/protocol/native-session-models/queued-followups';

import { colors, fonts } from '../../styles/theme-tokens.js';

export const NATIVE_LIVENESS_TICK_MS = 10_000;

/** What the Activity drawer reads and the 1-click controls it offers, owned by the session view. */
export interface NativeActivityPanel {
  /** `<executionNodeId>:<sessionId>`; a new key closes the drawer. */
  sessionKey: string;
  /** Same object while its inputs are unchanged; the drawer adds its own clock. */
  input: DeriveNativeSessionActivityInput;
  canInterrupt: boolean;
  controlsDisabled: boolean;
  watchError: string;
  interrupt(): void;
  steer(item: NativeActivityQueued): void;
  steerAll(items: readonly NativeQueuedFollowUp[]): void;
  cancelQueued(item: NativeQueuedFollowUp): void;
  cancelWatch(watchId: string): void;
}

export interface LivenessPillActivity {
  pill: NativeActivityPill;
  expanded: boolean;
  onToggle: () => void;
}

let drawerModule: Promise<unknown> | undefined;
/** The drawer chunk loads on first open, never at cold start. */
const loadActivityDrawer = () => (drawerModule ??= import('./native-session-activity-drawer.js'));

export function renderSessionLivenessPill(
  liveness: NativeSessionLiveness | null | undefined,
  activity?: LivenessPillActivity,
): TemplateResult | typeof nothing {
  if (!liveness) return nothing;
  const body = html`<span class="session-liveness-dot" aria-hidden="true"></span>
    <span class="session-liveness-label">${liveness.label}</span>`;
  if (!activity) {
    return html`<span
      class="session-liveness-pill"
      data-testid="native-session-liveness"
      data-tone=${liveness.tone}
      aria-label=${liveness.detail}
      title=${liveness.detail}
      >${body}</span
    >`;
  }
  const { pill } = activity;
  const label = pill.label ? `${liveness.detail}. ${pill.label}` : liveness.detail;
  return html`<button
    type="button"
    class="session-liveness-pill"
    data-testid="native-session-liveness"
    data-tone=${liveness.tone}
    aria-haspopup="dialog"
    aria-expanded=${activity.expanded ? 'true' : 'false'}
    aria-label=${`${label}. Show live activity`}
    title=${`${label}\nClick for live activity`}
    @click=${activity.onToggle}
  >
    ${body}${pill.label
      ? html`<span
          class="session-activity-count"
          data-testid="native-session-activity-count"
          data-active=${pill.activeCount}
          data-watches=${pill.watchCount}
          data-blocked=${pill.blocked ? 'true' : 'false'}
          >· ${pill.label}</span
        >`
      : nothing}
  </button>`;
}

/**
 * Isolated liveness pill element that owns its 10-second relative-age clock so the owning
 * `native-session-view` never re-renders (or resets streaming tool-tail scroll) on timer ticks.
 */
@customElement('native-session-liveness-pill')
export class NativeSessionLivenessPillView extends LitElement {
  @property({ attribute: false }) sessionState?: NativeSessionInfo['state'];
  @property({ attribute: false }) summary: NativeSessionLivenessSummary | null = null;
  @property({ type: Boolean }) active = false;
  @property({ attribute: false }) activity?: NativeActivityPanel;
  @state() private now = Date.now();
  @state() private open = false;
  @state() private drawerReady = false;
  @state() private loadError = '';
  private pill?: { input: DeriveNativeSessionActivityInput; value: NativeActivityPill };
  private timer?: ReturnType<typeof setInterval>;

  protected override createRenderRoot() {
    // Inherit nativeSessionLivenessStyles from the owning native-session-view shadow root.
    return this;
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  syncTimer(): void {
    const needed = this.isConnected && this.active && Boolean(this.summary);
    if (!needed) {
      this.clearTimer();
      return;
    }
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => {
      if (!this.isConnected) {
        this.clearTimer();
        return;
      }
      this.now = Date.now();
    }, NATIVE_LIVENESS_TICK_MS);
  }

  protected override willUpdate(changed: PropertyValues): void {
    if (changed.has('summary') || changed.has('sessionState') || changed.has('active')) {
      this.now = Date.now();
    }
    const previous = changed.get('activity') as NativeActivityPanel | undefined;
    if (changed.has('activity') && previous?.sessionKey !== this.activity?.sessionKey) {
      this.open = false;
    }
  }

  /** Counts only change with the inputs, so the 10s clock never re-derives them. */
  private pillModel(activity: NativeActivityPanel): NativeActivityPill {
    if (this.pill?.input !== activity.input) {
      this.pill = {
        input: activity.input,
        value: deriveNativeSessionActivity(activity.input).pill,
      };
    }
    return this.pill.value;
  }

  private toggle(): void {
    this.open = !this.open;
    this.loadError = '';
    if (!this.open || this.drawerReady) return;
    loadActivityDrawer().then(
      () => {
        this.drawerReady = true;
      },
      (error: unknown) => {
        // A failed chunk load (offline, redeploy) must be retryable on the next click.
        drawerModule = undefined;
        this.open = false;
        this.loadError = error instanceof Error ? error.message : String(error);
      },
    );
  }

  private close(restoreFocus: boolean): void {
    this.open = false;
    if (restoreFocus)
      this.querySelector<HTMLButtonElement>('button.session-liveness-pill')?.focus();
  }

  protected override updated(): void {
    this.syncTimer();
  }

  override connectedCallback(): void {
    super.connectedCallback();
    this.now = Date.now();
    this.syncTimer();
  }

  override disconnectedCallback(): void {
    this.clearTimer();
    super.disconnectedCallback();
  }

  override render() {
    if (!this.active || !this.summary) return nothing;
    const liveness = deriveNativeSessionLivenessFromSummary({
      state: this.sessionState,
      summary: this.summary,
      nowMs: this.now,
    });
    const activity = this.activity;
    if (!activity) return renderSessionLivenessPill(liveness);
    return html`${renderSessionLivenessPill(liveness, {
      pill: this.pillModel(activity),
      expanded: this.open,
      onToggle: () => this.toggle(),
    })}${this.loadError
      ? html`<span class="session-activity-error" role="alert">${this.loadError}</span>`
      : nothing}${this.open && this.drawerReady
      ? html`<native-session-activity-drawer
          .panel=${activity}
          .anchor=${this}
          @close=${(event: CustomEvent<{ restoreFocus: boolean }>) =>
            this.close(event.detail.restoreFocus)}
        ></native-session-activity-drawer>`
      : nothing}`;
  }
}

export const nativeSessionLivenessStyles = css`
  native-session-liveness-pill {
    display: inline-flex;
    flex-shrink: 0;
  }
  .session-liveness-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 9px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    --liveness-bg: rgba(255, 255, 255, 0.04);
    background: var(--liveness-bg);
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 600;
    line-height: 1.3;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .session-liveness-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
    flex-shrink: 0;
  }
  .session-liveness-label,
  .session-activity-count {
    font-variant-numeric: tabular-nums;
  }
  button.session-liveness-pill {
    cursor: pointer;
  }
  button.session-liveness-pill:hover:not(:disabled) {
    border-color: currentColor;
    background: var(--liveness-bg, rgba(255, 255, 255, 0.04));
  }
  .session-activity-count[data-blocked='true'] {
    color: ${unsafeCSS(colors.statusWarn)};
  }
  .session-activity-error {
    color: ${unsafeCSS(colors.statusFail)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .session-liveness-pill[data-tone='live'] {
    border-color: rgba(34, 197, 94, 0.42);
    --liveness-bg: rgba(34, 197, 94, 0.12);
    background: var(--liveness-bg);
    color: ${unsafeCSS(colors.statusOk)};
  }
  .session-liveness-pill[data-tone='tool'] {
    border-color: rgba(6, 182, 212, 0.48);
    --liveness-bg: rgba(6, 182, 212, 0.12);
    background: var(--liveness-bg);
    color: ${unsafeCSS(colors.lifecycleManual)};
  }
  .session-liveness-pill[data-tone='quiet'] {
    border-color: rgba(245, 158, 11, 0.42);
    --liveness-bg: rgba(245, 158, 11, 0.1);
    background: var(--liveness-bg);
    color: ${unsafeCSS(colors.statusWarn)};
  }
  .session-liveness-pill[data-tone='stale'] {
    border-color: rgba(239, 68, 68, 0.6);
    --liveness-bg: rgba(239, 68, 68, 0.16);
    background: var(--liveness-bg);
    color: ${unsafeCSS(colors.statusFail)};
  }
  .session-liveness-pill[data-tone='idle'] {
    border-color: rgba(255, 255, 255, 0.12);
    --liveness-bg: rgba(255, 255, 255, 0.04);
    background: var(--liveness-bg);
    color: ${unsafeCSS(colors.textMuted)};
  }
`;
