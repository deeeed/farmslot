// One run open in the right panel of an Evals view: the same embedded run detail everywhere, with
// the way back to what it was opened from.
import { css, html, type LitElement, nothing } from 'lit';

import '../runs/run-detail.js';

import { hashRoute } from '../../utils/url-state.js';

export interface EvalRunPanelOptions {
  runId: string;
  /** Shown above the run. */
  before?: unknown;
}

/** The button a nested panel starts with. */
export function renderEvalPanelBack(label: string, back: () => void) {
  return html`<div class="panel-back">
    <button class="eval-button" data-testid="eval-panel-back" @click=${back}>← ${label}</button>
  </div>`;
}

export class EvalRunPanel {
  private runId = '';

  constructor(private readonly host: LitElement) {}

  /**
   * Run detail writes its artifact and evidence choices as links to the run's own page, some without
   * a navigation. The page then has to follow, or Evals would stay shown under another address.
   */
  private readonly followRunLink = {
    // Some of its viewers stop their clicks, so these are seen on the way in.
    capture: true,
    handleEvent: () => {
      const { runId } = this;
      requestAnimationFrame(() => {
        if (this.host.isConnected && hashRoute() === `run/${runId}`)
          window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
    },
  };

  render({ runId, before = nothing }: EvalRunPanelOptions) {
    this.runId = runId;
    return html`<div
      class="run-panel"
      @click=${this.followRunLink}
      @input=${this.followRunLink}
      @keydown=${this.followRunLink}
    >
      ${before}
      <run-detail .runId=${runId} embedded></run-detail>
    </div>`;
  }
}

export const evalRunPanelStyles = css`
  .run-panel {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-width: 0;
  }
  .run-panel > :is(run-detail, eval-live-comparison) {
    flex: 1;
    min-height: 0;
  }
  .panel-back {
    flex: none;
    padding: 8px 12px 0;
  }
`;
