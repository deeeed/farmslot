import { html, nothing, type TemplateResult } from 'lit';

import type { NativeSessionInfo } from '@farmslot/protocol';
import type { NativeContextFillMetrics } from '@farmslot/protocol/client-cache';
import {
  buildNativeSessionHandoverBrief,
  describeNativeSessionHealth,
  dismissNativeSessionHealthBanner,
  evaluateNativeSessionInfoHealth,
  formatNativeSessionHealthPillLabel,
  formatNativeSessionHealthStripDetail,
  type NativeSessionHealthBannerState,
  type NativeSessionHealthDismissal,
  type NativeSessionHealthEvaluation,
  nativeSessionHealthTurnKey,
  resolveNativeSessionHealthBannerState,
} from '@farmslot/protocol/native-session-models';

import { copyTextToClipboard } from '../../utils/clipboard.js';
import { safeLsGet } from '../../utils/storage.js';

import type { NativeSessionViewState } from './native-session-view/native-session-view-state.js';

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
  .session-health-summary {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: 1 1 0;
    min-width: 0;
    overflow: hidden;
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

/** The turn and tone dismissed per view. Ephemeral: never in the URL. */
const dismissedByHost = new WeakMap<SessionHealthBannerHost, NativeSessionHealthDismissal>();

function focusControlAfterUpdate(host: SessionHealthBannerHost, testId: string): void {
  void host.updateComplete?.then(() => {
    const target = host.renderRoot?.querySelector(`[data-testid="${testId}"]`);
    if (
      target &&
      typeof target === 'object' &&
      'focus' in target &&
      typeof target.focus === 'function'
    )
      target.focus();
  });
}

export interface SessionHealthBannerModel {
  evaluation: NativeSessionHealthEvaluation;
  displayState: Exclude<NativeSessionHealthBannerState, 'hidden'>;
  canCompact: boolean;
  /** Open the launcher here with the brief as its first message; otherwise copy the brief. */
  canStartHere: boolean;
}

export interface SessionHealthBannerActions {
  onCompact(): void;
  onHandover(): void;
  onDismiss(): void;
  onExpand(): void;
}

export function renderSessionHealthBanner(
  model: SessionHealthBannerModel,
  actions: SessionHealthBannerActions,
): TemplateResult {
  const { evaluation, displayState } = model;
  const critical = evaluation.tone === 'critical';
  const pillLabel = formatNativeSessionHealthPillLabel(evaluation);
  const detailLabel = formatNativeSessionHealthStripDetail(evaluation);
  const fullDescription = describeNativeSessionHealth(evaluation);

  if (displayState === 'collapsed') {
    return html`${BANNER_STYLE}
      <div class="session-health-pill-row">
        <button
          type="button"
          class="session-health-pill"
          data-testid="native-session-health-pill"
          data-tone=${evaluation.tone}
          aria-expanded="false"
          title=${`${fullDescription} Click to expand.`}
          @click=${actions.onExpand}
        >
          <span class="session-health-dot" aria-hidden="true"></span>
          <span>${pillLabel}</span>
        </button>
      </div>`;
  }

  return html`${BANNER_STYLE}
    <div
      class="session-health-banner"
      data-testid="native-session-health-banner"
      data-tone=${evaluation.tone}
      role=${critical ? 'alert' : 'status'}
      title=${fullDescription}
    >
      <div class="session-health-summary" aria-label=${fullDescription}>
        <span class="session-health-dot" aria-hidden="true"></span>
        <span class="session-health-text">
          <strong class="session-health-metric">${pillLabel}</strong>
          <span class="session-health-detail"> · ${detailLabel}</span>
        </span>
      </div>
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
        <button
          type="button"
          class="primary"
          data-testid="native-session-health-handover"
          @click=${actions.onHandover}
        >
          ${model.canStartHere ? 'Hand over' : 'Copy brief'}
        </button>
        <button
          type="button"
          data-testid="native-session-health-dismiss"
          title="Collapse into a compact pill until the next turn"
          @click=${actions.onDismiss}
        >
          Dismiss
        </button>
      </div>
    </div>`;
}

/** The growth banner for the open session: context fill, journal size, spend and age. */
export function renderHostSessionHealthBanner(
  host: SessionHealthBannerHost,
  session: NativeSessionInfo | undefined,
  contextFill: NativeContextFillMetrics | null,
): TemplateResult | typeof nothing {
  if (!session || host.worker) return nothing;
  const evaluation = evaluateNativeSessionInfoHealth(session, contextFill?.fillPercent, Date.now());
  const turnKey = nativeSessionHealthTurnKey(session);
  const displayState = resolveNativeSessionHealthBannerState(
    evaluation.tone,
    dismissedByHost.get(host),
    turnKey,
  );
  if (displayState === 'hidden') return nothing;
  const canStartHere = !host.fixedTarget && !host.compact;
  return renderSessionHealthBanner(
    {
      evaluation,
      displayState,
      canCompact: Boolean(host.canSend && session.capabilities.contextCompaction),
      canStartHere,
    },
    {
      onCompact: () => void host.dispatchCompact(),
      onHandover: () => {
        const brief = buildNativeSessionHandoverBrief(session, evaluation);
        if (!canStartHere) {
          void copyTextToClipboard(brief);
          return;
        }
        host.startNewSessionHere(session);
        // The launcher's first message opens the fresh session with the brief, above any draft
        // already saved for a new session so nothing typed there is lost.
        const saved = safeLsGet(host.key('new-prompt'))?.trim();
        // A repeat handover keeps the whole saved draft, including edits made below the brief.
        host.prepareUnsentDraft(
          !saved ? brief : saved.includes(brief) ? saved : `${brief}\n\n${saved}`,
        );
      },
      onDismiss: () => {
        const next = dismissNativeSessionHealthBanner(evaluation.tone, turnKey);
        if (next) dismissedByHost.set(host, next);
        host.requestUpdate();
        focusControlAfterUpdate(host, 'native-session-health-pill');
      },
      onExpand: () => {
        dismissedByHost.delete(host);
        host.requestUpdate();
        focusControlAfterUpdate(host, 'native-session-health-dismiss');
      },
    },
  );
}
