import { html } from 'lit';

import {
  type RunnerModelBadgeInput,
  runnerModelBadgePresentation,
} from './runner-model-badge-model.js';

let elementRequested = false;

/**
 * Fleet renders badges on cold start, so the element and its styles load as their own chunk;
 * a rendered tag upgrades in place (Lit keeps properties set before the upgrade).
 */
function requestRunnerModelBadgeElement(): void {
  if (elementRequested || typeof customElements === 'undefined') return;
  elementRequested = true;
  void import('./runner-model-badge.js');
}

/** The one runner/model badge for every Command Center screen; `empty` when neither is known. */
export function renderRunnerModelBadge(input: RunnerModelBadgeInput, empty = '-') {
  if (!runnerModelBadgePresentation(input)) return empty;
  requestRunnerModelBadgeElement();
  return html`<runner-model-badge
    .runner=${input.runner ?? ''}
    .model=${input.model ?? ''}
    .effort=${input.effort ?? ''}
    ?idle=${Boolean(input.idle)}
  ></runner-model-badge>`;
}
