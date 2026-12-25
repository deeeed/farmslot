import { html, nothing, type TemplateResult } from 'lit';

import type { NativeSessionInfo } from '@farmslot/protocol';
import type { NativeContextFillMetrics } from '@farmslot/protocol/client-cache';
import {
  actionableNativeSessionHealth,
  buildNativeSessionHandoverBrief,
  describeNativeSessionHealth,
  dismissNativeSessionHealthBanner,
  evaluateNativeSessionInfoHealth,
  explainNativeSessionHealth,
  formatNativeSessionHealthPillLabel,
  formatNativeSessionHealthStripDetail,
  isNativeSessionHealthSnoozed,
  type NativeSessionHealthBannerState,
  type NativeSessionHealthDismissal,
  type NativeSessionHealthEvaluation,
  resolveNativeSessionHealthBannerState,
} from '@farmslot/protocol/native-session-models';

import { copyTextToClipboard } from '../../utils/clipboard.js';
import { safeLsGet } from '../../utils/storage.js';

import type { NativeSessionViewState } from './native-session-view/native-session-view-state.js';
import {
  renderSessionHealthDetails,
  SESSION_HEALTH_DETAILS_ID,
  type SessionHealthDetailsActions,
  type SessionHealthDetailsModel,
} from './native-session-health-details.js';

const BANNER_STYLE = html`<style>
  .session-health-banner {
    flex-shrink: 0;
    display: flex;
    flex-wrap: nowrap;
    align-items: center;
    gap: 8px;
    margin: 4px 10px;
    padding: 4px 8px;
    border-radius: 6px;
    border: 1px solid rgba(245, 158, 11, 0.5);
    background: rgba(245, 158, 11, 0.1);
    font-size: 12px;
    line-height: 1.3;
    min-width: 0;
  }
  .session-health-banner[data-tone='critical'] {
    border-color: rgba(239, 68, 68, 0.6);
    background: rgba(239, 68, 68, 0.12);
  }
  button.session-health-summary {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: 1 1 0;
    min-width: 0;
    overflow: hidden;
    padding: 0;
    border: none;
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .session-health-dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    flex: 0 0 auto;
    background: #f59e0b;
  }
  .session-health-banner[data-tone='critical'] .session-health-dot,
  .session-health-pill[data-tone='critical'] .session-health-dot {
    background: #ef4444;
  }
  .session-health-text {
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .session-health-metric {
    color: #f59e0b;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
  .session-health-banner[data-tone='critical'] .session-health-metric {
    color: #ef4444;
  }
  .session-health-detail {
    color: var(--text-secondary, #a1a1aa);
  }
  .session-health-actions {
    display: flex;
    align-items: center;
    gap: 4px;
    flex: 0 0 auto;
  }
  .session-health-actions button {
    font-size: 11px;
    line-height: 1.25;
    padding: 3px 7px;
    white-space: nowrap;
  }
  .session-health-pill-row {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 3px 10px;
  }
  button.session-health-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    border-radius: 999px;
    padding: 2px 9px;
    font-size: 11px;
    font-weight: 600;
    line-height: 1.4;
    font-variant-numeric: tabular-nums;
    border: 1px solid rgba(245, 158, 11, 0.55);
    background: rgba(245, 158, 11, 0.14);
    color: #f59e0b;
  }
  button.session-health-pill:hover {
    border-color: rgba(245, 158, 11, 0.85);
    background: rgba(245, 158, 11, 0.22);
  }
  button.session-health-pill[data-tone='critical'] {
    border-color: rgba(239, 68, 68, 0.65);
    background: rgba(239, 68, 68, 0.16);
    color: #ef4444;
  }
  button.session-health-pill[data-tone='critical']:hover {
    border-color: rgba(239, 68, 68, 0.9);
    background: rgba(239, 68, 68, 0.24);
  }
  @media (max-width: 520px) {
    .session-health-banner {
      margin: 4px 6px;
      padding: 4px 6px;
      gap: 5px;
      font-size: 11px;
    }
    .session-health-actions button {
      padding: 2px 5px;
      font-size: 11px;
    }
    .session-health-pill-row {
      margin: 3px 6px;
    }
  }
</style>`;

export type SessionHealthBannerHost = Pick<
  NativeSessionViewState,
  | 'worker'
  | 'fixedTarget'
  | 'compact'
  | 'canSend'
  | 'dispatchCompact'
  | 'startNewSessionHere'
  | 'prepareUnsentDraft'
  | 'key'
  | 'requestUpdate'
> & {
  updateComplete?: Promise<unknown>;
  renderRoot?: { querySelector(selector: string): unknown };
};

/** Session-scoped snoozes, kept across views of the same session. Ephemeral: never in the URL. */
const snoozedBySession = new Map<string, NativeSessionHealthDismissal>();
/** The open details panel in each view, for one session. Ephemeral: never in the URL. */
interface DetailsPanelState {
  sessionId: string;
  copyFailed: boolean;
  /** A copy is in flight for this panel; its result applies only while this object is current. */
  copying: boolean;
}
const detailsByHost = new WeakMap<object, DetailsPanelState>();

/** Closes a view's details panel for one that takes its place; the caller renders and moves focus. */
export function closeSessionHealthDetails(host: object): void {
  detailsByHost.delete(host);
}

/** The strip's summary or the pill, whichever the next render shows. */
const BANNER_TRIGGERS = ['native-session-health-summary', 'native-session-health-pill'];

/** Focus the first of `testIds` present after the next render. */
function focusControlAfterUpdate(host: SessionHealthBannerHost, testIds: string | string[]): void {
  void host.updateComplete?.then(() => {
    for (const testId of typeof testIds === 'string' ? [testIds] : testIds) {
      const target = host.renderRoot?.querySelector(`[data-testid="${testId}"]`);
      if (
        target &&
        typeof target === 'object' &&
        'focus' in target &&
        typeof target.focus === 'function'
      ) {
        target.focus();
        return;
      }
    }
  });
}

export interface SessionHealthBannerModel extends SessionHealthDetailsModel {
  /** The rollover action: in the strip, beside a critical pill, or in a quiet pill's details. */
  rollover?: TemplateResult | typeof nothing;
  evaluation: NativeSessionHealthEvaluation;
  displayState: Exclude<NativeSessionHealthBannerState, 'hidden'>;
  description: string;
  detailsOpen: boolean;
}

export interface SessionHealthBannerActions extends SessionHealthDetailsActions {
  onOpenDetails(): void;
  onToggleDetails(): void;
}

/** A pill short of critical stays a bare pill: its rollover action is in the details panel. */
const isQuietPill = (model: SessionHealthBannerModel): boolean =>
  model.displayState === 'collapsed' && model.tone !== 'critical';

function renderBannerSurface(
  model: SessionHealthBannerModel,
  actions: SessionHealthBannerActions,
): TemplateResult {
  const { evaluation, description, detailsOpen } = model;
  const pillLabel = formatNativeSessionHealthPillLabel(evaluation);
  if (model.displayState === 'collapsed') {
    return html`<div class="session-health-pill-row">
      <button
        type="button"
        class="session-health-pill"
        data-testid="native-session-health-pill"
        data-tone=${evaluation.tone}
        aria-expanded=${detailsOpen ? 'true' : 'false'}
        aria-controls=${SESSION_HEALTH_DETAILS_ID}
        title=${`${description} Click for details.`}
        @click=${actions.onToggleDetails}
      >
        <span class="session-health-dot" aria-hidden="true"></span>
        <span>${pillLabel}</span>
      </button>
      ${isQuietPill(model)
        ? nothing
        : html`<span class="session-health-actions">${model.rollover ?? nothing}</span>`}
    </div>`;
  }
  const critical = evaluation.tone === 'critical';
  return html`<div
    class="session-health-banner"
    data-testid="native-session-health-banner"
    data-tone=${evaluation.tone}
    role=${critical ? 'alert' : 'status'}
  >
    <button
      type="button"
      class="session-health-summary"
      data-testid="native-session-health-summary"
      aria-expanded=${detailsOpen ? 'true' : 'false'}
      aria-controls=${SESSION_HEALTH_DETAILS_ID}
      aria-label=${`${description} Show details.`}
      title=${description}
      @click=${actions.onToggleDetails}
    >
      <span class="session-health-dot" aria-hidden="true"></span>
      <span class="session-health-text">
        <strong class="session-health-metric">${pillLabel}</strong>
        <span class="session-health-detail">
          · ${formatNativeSessionHealthStripDetail(evaluation)}</span
        >
      </span>
    </button>
    <div class="session-health-actions">
      ${model.canCompact
        ? html`<button
            type="button"
            data-testid="native-session-health-compact"
            @click=${actions.onCompact}
          >
            Compact
          </button>`
        : nothing}
      ${model.rollover ?? nothing}
      <button
        type="button"
        class="primary"
        data-testid="native-session-health-handover"
        @click=${actions.onOpenDetails}
      >
        Copy handover brief
      </button>
      <button
        type="button"
        data-testid="native-session-health-dismiss"
        title=${critical
          ? 'Collapse into a red pill for this session'
          : 'Collapse into a pill until this session turns critical'}
        @click=${actions.onSnooze}
      >
        ${critical ? 'Collapse' : 'Snooze'}
      </button>
    </div>
  </div>`;
}

/** The strip or pill, plus the explanation panel when it is open. */
export function renderSessionHealthBanner(
  model: SessionHealthBannerModel,
  actions: SessionHealthBannerActions,
): TemplateResult {
  return html`${BANNER_STYLE}${renderBannerSurface(model, actions)}${model.detailsOpen
    ? renderSessionHealthDetails(model, actions, isQuietPill(model) ? model.rollover : nothing)
    : nothing}`;
}

/** Open the launcher here with the brief above any draft already saved for a new session. */
function startHereWithBrief(
  host: SessionHealthBannerHost,
  session: NativeSessionInfo,
  brief: string,
): void {
  host.startNewSessionHere(session);
  const saved = safeLsGet(host.key('new-prompt'))?.trim();
  // A repeat handover keeps the whole saved draft, including edits made below the brief.
  host.prepareUnsentDraft(!saved ? brief : saved.includes(brief) ? saved : `${brief}\n\n${saved}`);
}

interface HostBannerContext {
  host: SessionHealthBannerHost;
  session: NativeSessionInfo;
  evaluation: NativeSessionHealthEvaluation;
  canStartHere: boolean;
  panel: DetailsPanelState | undefined;
}

function hostBannerActions(context: HostBannerContext): SessionHealthBannerActions {
  const { host, session, evaluation, canStartHere, panel } = context;
  const setPanel = (next: DetailsPanelState | undefined) => {
    if (next) detailsByHost.set(host, next);
    else detailsByHost.delete(host);
    host.requestUpdate();
  };
  const openPanel = () => {
    // An open panel stays as it is, so a repeat Copy handover brief never drops a copy in flight.
    if (!panel) setPanel({ sessionId: session.id, copyFailed: false, copying: false });
    focusControlAfterUpdate(host, 'native-session-health-details');
  };
  const closePanel = () => {
    setPanel(undefined);
    // Resolved after the render, so a pill that escalated to the strip still gets focus back.
    focusControlAfterUpdate(host, BANNER_TRIGGERS);
  };
  return {
    onCompact: () => {
      if (panel) closePanel();
      void host.dispatchCompact();
    },
    onOpenDetails: openPanel,
    onToggleDetails: () => (panel ? closePanel() : openPanel()),
    onConfirmHandover: () => {
      const brief = buildNativeSessionHandoverBrief(session, evaluation);
      if (canStartHere) {
        setPanel(undefined);
        startHereWithBrief(host, session, brief);
        return;
      }
      if (panel?.copying) return;
      const pending: DetailsPanelState = {
        sessionId: session.id,
        copyFailed: false,
        copying: true,
      };
      setPanel(pending);
      // A result lands only on the panel it was started from: one closed, reopened or switched
      // since then is left alone.
      const current = () => detailsByHost.get(host) === pending;
      copyTextToClipboard(brief).then(
        () => {
          if (current()) closePanel();
        },
        // A failed copy is shown on the panel's primary button, which retries it.
        () => {
          if (current()) setPanel({ sessionId: session.id, copyFailed: true, copying: false });
        },
      );
    },
    onSnooze: () => {
      const next = dismissNativeSessionHealthBanner(evaluation.tone, session.id);
      if (next) snoozedBySession.set(session.id, next);
      setPanel(undefined);
      focusControlAfterUpdate(host, 'native-session-health-pill');
    },
    onClose: closePanel,
  };
}

/** The growth banner for the open session: context fill, journal size, spend and age. */
export function renderHostSessionHealthBanner(
  host: SessionHealthBannerHost,
  session: NativeSessionInfo | undefined,
  contextFill: NativeContextFillMetrics | null,
  renderRollover?: (evaluation: NativeSessionHealthEvaluation) => TemplateResult | typeof nothing,
): TemplateResult | typeof nothing {
  if (!session || host.worker) {
    detailsByHost.delete(host);
    return nothing;
  }
  const now = Date.now();
  const evaluation = actionableNativeSessionHealth(
    evaluateNativeSessionInfoHealth(session, contextFill?.fillPercent, now),
  );
  const snooze = snoozedBySession.get(session.id);
  const displayState = resolveNativeSessionHealthBannerState(evaluation, session, snooze);
  // A panel belongs to the session it was opened for and lapses with the banner, so switching
  // away and back, or a recovery followed by a new warning, never reopens it.
  let panel = detailsByHost.get(host);
  if (panel && (panel.sessionId !== session.id || displayState === 'hidden')) {
    detailsByHost.delete(host);
    panel = undefined;
  }
  if (displayState === 'hidden' || evaluation.tone === 'ok') return nothing;
  const canStartHere = !host.fixedTarget && !host.compact;
  return renderSessionHealthBanner(
    {
      evaluation,
      rollover: renderRollover?.(evaluation),
      tone: evaluation.tone,
      displayState,
      description: describeNativeSessionHealth(evaluation, session),
      explanation: explainNativeSessionHealth(evaluation, session, contextFill, {
        now,
        handover: canStartHere ? 'draft' : 'copy',
      }),
      detailsOpen: Boolean(panel),
      copyFailed: panel?.copyFailed ?? false,
      canCompact: Boolean(host.canSend && session.capabilities.contextCompaction),
      canStartHere,
      snoozed: isNativeSessionHealthSnoozed(evaluation.tone, session.id, snooze),
    },
    hostBannerActions({ host, session, evaluation, canStartHere, panel }),
  );
}
