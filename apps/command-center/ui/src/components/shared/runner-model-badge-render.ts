import { html } from 'lit';

import type { RunnerModelBadgeInput } from './runner-model-badge-model.js';

let elementRequested = false;

/**
 * Fleet renders badges on cold start, so the element, its styles and its label logic load as
 * their own chunk; a rendered tag upgrades in place (Lit keeps properties set before the upgrade).
 */
function requestRunnerModelBadgeElement(): void {
  if (elementRequested || typeof customElements === 'undefined') return;
  elementRequested = true;
  void import('./runner-model-badge.js');
}

/** The one runner/model badge for every Command Center screen; `empty` when neither is known. */
export function renderRunnerModelBadge(input: RunnerModelBadgeInput, empty = '—') {
  if (!input.runner?.trim() && !input.model?.trim()) return empty;
  requestRunnerModelBadgeElement();
  return html`<runner-model-badge
    .runner=${input.runner ?? ''}
    .model=${input.model ?? ''}
    .effort=${input.effort ?? ''}
    ?with-effort=${input.effort !== undefined}
    ?hide-default-effort=${Boolean(input.hideDefaultEffort)}
    ?idle=${Boolean(input.idle)}
  ></runner-model-badge>`;
}
