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
  deriveNativeSessionLivenessFromSummary,
  type NativeSessionInfo,
  type NativeSessionLiveness,
  type NativeSessionLivenessSummary,
} from '@farmslot/protocol';

import { colors, fonts } from '../../styles/theme-tokens.js';

export const NATIVE_LIVENESS_TICK_MS = 10_000;

export function renderSessionLivenessPill(
  liveness: NativeSessionLiveness | null | undefined,
): TemplateResult | typeof nothing {
  if (!liveness) return nothing;
  return html`<span
    class="session-liveness-pill"
    data-testid="native-session-liveness"
    data-tone=${liveness.tone}
    aria-label=${liveness.detail}
    title=${liveness.detail}
  >
    <span class="session-liveness-dot" aria-hidden="true"></span>
    <span class="session-liveness-label">${liveness.label}</span>
  </span>`;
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
  @state() private now = Date.now();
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
    return renderSessionLivenessPill(liveness);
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
    background: rgba(255, 255, 255, 0.04);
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
  .session-liveness-label {
    font-variant-numeric: tabular-nums;
  }
  .session-liveness-pill[data-tone='live'] {
    border-color: rgba(34, 197, 94, 0.42);
    background: rgba(34, 197, 94, 0.12);
    color: ${unsafeCSS(colors.statusOk)};
  }
  .session-liveness-pill[data-tone='tool'] {
    border-color: rgba(6, 182, 212, 0.48);
    background: rgba(6, 182, 212, 0.12);
    color: ${unsafeCSS(colors.lifecycleManual)};
  }
  .session-liveness-pill[data-tone='quiet'] {
    border-color: rgba(245, 158, 11, 0.42);
    background: rgba(245, 158, 11, 0.1);
    color: ${unsafeCSS(colors.statusWarn)};
  }
  .session-liveness-pill[data-tone='stale'] {
    border-color: rgba(239, 68, 68, 0.6);
    background: rgba(239, 68, 68, 0.16);
    color: ${unsafeCSS(colors.statusFail)};
  }
  .session-liveness-pill[data-tone='idle'] {
    border-color: rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.04);
    color: ${unsafeCSS(colors.textMuted)};
  }
`;
