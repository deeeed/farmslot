import { LitElement, nothing, type PropertyValues } from 'lit';
import { customElement, property } from 'lit/decorators.js';

import {
  evalRunProvenanceView,
  type EvalTrialResultGetResult,
  Methods,
  type Run,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { readFailureText, ResourceQueryController } from '../shared/resource-query-controller.js';

import { evalProvenanceStyles, renderEvalProvenance } from './run-eval-provenance-view.js';

/** Run Detail's operator-only eval reference; reads the trial result only for linked eval runs. */
@customElement('run-eval-provenance')
export class RunEvalProvenance extends LitElement {
  static styles = evalProvenanceStyles;

  @property({ attribute: false }) run: Run | null = null;
  private readonly trial = new ResourceQueryController<EvalTrialResultGetResult>(this);

  protected willUpdate(changed: PropertyValues<this>): void {
    if (!changed.has('run')) return;
    this.trial.setQuery(
      this.run?.engineState?.evalExperiment
        ? resourceQuery<EvalTrialResultGetResult>(Methods.EVAL_TRIAL_RESULT_GET, {
            runId: this.run.id,
          })
        : undefined,
    );
  }

  render() {
    const data = this.trial.belongsToWorkspace ? this.trial.state.data : undefined;
    const view = this.run && evalRunProvenanceView(this.run, data);
    if (!view) return nothing;
    return renderEvalProvenance(view, readFailureText(this.trial), data !== undefined);
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'run-eval-provenance': RunEvalProvenance;
  }
}
