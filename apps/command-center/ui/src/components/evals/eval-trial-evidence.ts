// The screenshots and videos one trial left, opened in the shared viewer. The capture bytes come
// through the operator's own authenticated run-artifact reads.
import { css, html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import { Methods, type RunGetResult, type RunRecipeRunsForRunResult } from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import '../shared/media-lightbox.js';

import { visualUrl } from '../runs/run-detail/visual-evidence-selection.js';
import { renderRunVisualProof, type RunDetailVisual } from '../runs/run-visual-proof.js';
import { runVisualProofStyles } from '../runs/run-visual-proof-styles.js';
import type { LightboxItem } from '../shared/media-lightbox-types.js';
import { readFailureText, ResourceQueryController } from '../shared/resource-query-controller.js';

import { evalTrialEvidence } from './eval-live-trial-model.js';

export const evalRunQuery = (runId: string) =>
  resourceQuery<RunGetResult>(Methods.RUN_GET, { runId });
export const evalRunRecipesQuery = (runId: string) =>
  resourceQuery<RunRecipeRunsForRunResult>(Methods.RUN_RECIPE_RUNS_FOR_RUN, {
    runId,
    includeRecordedEvidence: true,
  });

@customElement('eval-trial-evidence')
export class EvalTrialEvidenceView extends LitElement {
  @property() runId = '';
  @state() private expanded = false;
  /** The open capture; -1 while the viewer is closed. */
  @state() private opened = -1;
  private readonly run = new ResourceQueryController<RunGetResult>(this);
  private readonly recipes = new ResourceQueryController<RunRecipeRunsForRunResult>(this);

  protected override willUpdate(): void {
    this.run.setQuery(this.runId ? evalRunQuery(this.runId) : undefined);
    this.recipes.setQuery(this.runId ? evalRunRecipesQuery(this.runId) : undefined);
  }

  override render() {
    const run = this.run.state.data?.run;
    const failure = readFailureText(this.run) ?? readFailureText(this.recipes);
    if (!run) return html`<p role="status">${failure ?? 'Reading captures…'}</p>`;
    const { visual } = evalTrialEvidence(run, this.recipes.state.data);
    const open = (capture: RunDetailVisual) => {
      this.opened = visual.visuals.findIndex(({ key }) => key === capture.key);
    };
    const items = visual.visuals.map(
      (capture): LightboxItem => ({
        url: visualUrl(run.id, capture),
        path: capture.key,
        purpose: capture.artifact.purpose,
        caption: capture.label,
      }),
    );
    return html`${failure ? html`<p role="status">${failure}</p>` : nothing}
      ${renderRunVisualProof({
        evidence: visual,
        loading: !this.recipes.state.data && !failure,
        expanded: this.expanded,
        onToggleExpanded: () => (this.expanded = !this.expanded),
        url: (capture) => visualUrl(run.id, capture),
        open,
        openPair: (_pair, capture) => open(capture),
      })}
      <media-lightbox
        .items=${items}
        .open=${this.opened >= 0}
        .selectedIndex=${Math.max(this.opened, 0)}
        @lightbox-close=${() => (this.opened = -1)}
        @lightbox-navigate=${(event: CustomEvent<{ index: number }>) =>
          (this.opened = event.detail.index)}
      ></media-lightbox>`;
  }

  static override styles = [
    runVisualProofStyles,
    css`
      :host {
        display: block;
        min-width: 0;
      }
      p {
        color: #a9a9bd;
        font-size: 12px;
      }
      .visual-pair .visual-media {
        height: 200px;
      }
      .evidence-link {
        border: 1px solid #555570;
        border-radius: 4px;
        background: #16162a;
        color: #e0e0e8;
        font: inherit;
        cursor: pointer;
      }
      button:focus-visible {
        outline: 2px solid #a5a8ff;
        outline-offset: 1px;
      }
    `,
  ];
}
