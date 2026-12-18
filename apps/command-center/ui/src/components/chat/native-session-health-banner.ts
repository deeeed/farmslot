import { html, nothing, type TemplateResult } from 'lit';

import type { NativeSessionInfo } from '@farmslot/protocol';
import type { NativeContextFillMetrics } from '@farmslot/protocol/client-cache';
import {
  buildNativeSessionHandoverBrief,
  describeNativeSessionHealth,
  evaluateNativeSessionInfoHealth,
  isNativeSessionHealthBannerVisible,
  type NativeSessionHealthEvaluation,
  nativeSessionHealthTurnKey,
} from '@farmslot/protocol/native-session-models';

import { copyTextToClipboard } from '../../utils/clipboard.js';
import { safeLsGet } from '../../utils/storage.js';

import { prepareUnsentDraft } from './native-session-view/native-session-view-composer-effects.js';
import type { NativeSessionViewState } from './native-session-view/native-session-view-state.js';

const BANNER_STYLE = html`<style>
  .session-health-banner {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 10px;
    margin: 4px 0;
    padding: 6px 10px;
    border-radius: 6px;
    border: 1px solid rgba(245, 158, 11, 0.5);
    background: rgba(245, 158, 11, 0.1);
    font-size: 12px;
    line-height: 1.4;
  }
  .session-health-banner[data-tone='critical'] {
    border-color: rgba(239, 68, 68, 0.6);
    background: rgba(239, 68, 68, 0.12);
  }
  .session-health-banner p {
    flex: 1 1 240px;
    margin: 0;
  }
  .session-health-banner strong {
    margin-right: 4px;
    color: #f59e0b;
  }
  .session-health-banner[data-tone='critical'] strong {
    color: #ef4444;
  }
  .session-health-actions {
    display: flex;
    gap: 6px;
  }
  .session-health-actions button {
    font-size: 12px;
    padding: 2px 8px;
  }
</style>`;

/** The turn a warning was dismissed in, per view. Ephemeral: never in the URL. */
const dismissedTurns = new WeakMap<NativeSessionViewState, string>();

export interface SessionHealthBannerModel {
  evaluation: NativeSessionHealthEvaluation;
  canCompact: boolean;
  /** Open the launcher here with the brief as its first message; otherwise copy the brief. */
  canStartHere: boolean;
}

export function renderSessionHealthBanner(
  model: SessionHealthBannerModel,
  actions: { onCompact(): void; onHandover(): void; onDismiss(): void },
): TemplateResult {
  const { evaluation } = model;
  const critical = evaluation.tone === 'critical';
  return html`${BANNER_STYLE}
    <div
      class="session-health-banner"
      data-testid="native-session-health-banner"
      data-tone=${evaluation.tone}
      role=${critical ? 'alert' : 'status'}
    >
      <p>
        <strong>${critical ? 'Session too large:' : 'Session growing large:'}</strong>
        ${describeNativeSessionHealth(evaluation)}
      </p>
      <div class="session-health-actions">
        ${model.canCompact
          ? html`<button
              type="button"
              data-testid="native-session-health-compact"
              @click=${actions.onCompact}
            >
              Compact now
            </button>`
          : nothing}
        <button
          type="button"
          class="primary"
          data-testid="native-session-health-handover"
          @click=${actions.onHandover}
        >
          ${model.canStartHere ? 'Hand over to fresh session' : 'Copy handover brief'}
        </button>
        ${critical
          ? nothing
          : html`<button
              type="button"
              data-testid="native-session-health-dismiss"
              title="Hide until the next turn completes"
              @click=${actions.onDismiss}
            >
              Dismiss
            </button>`}
      </div>
    </div>`;
}

/** The growth banner for the open session: context fill, journal size, spend and age. */
export function renderHostSessionHealthBanner(
  host: NativeSessionViewState,
  session: NativeSessionInfo | undefined,
  contextFill: NativeContextFillMetrics | null,
): TemplateResult | typeof nothing {
  if (!session || host.worker) return nothing;
  const evaluation = evaluateNativeSessionInfoHealth(session, contextFill?.fillPercent, Date.now());
  const turnKey = nativeSessionHealthTurnKey(session);
  if (!isNativeSessionHealthBannerVisible(evaluation.tone, dismissedTurns.get(host), turnKey))
    return nothing;
  const canStartHere = !host.fixedTarget && !host.compact;
  return renderSessionHealthBanner(
    {
      evaluation,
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
        prepareUnsentDraft(
          host,
          !saved ? brief : saved.includes(brief) ? saved : `${brief}\n\n${saved}`,
        );
      },
      onDismiss: () => {
        dismissedTurns.set(host, turnKey);
        host.requestUpdate();
      },
    },
  );
}
