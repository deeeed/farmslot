import { html, type TemplateResult } from 'lit';

import { hashParams } from '../../utils/url-state.js';
import { renderFleetSkeleton } from '../fleet-map/fleet-skeleton.js';
import { renderLazyView } from '../shared/lazy-view-renderer.js';

import { shellLazyPanels } from './lazy-panels.js';

/** The Fleet view, or its skeleton once its code has taken 200 ms, so a quick load does not flash. */
export function renderFleetRoute(): TemplateResult {
  const view = renderLazyView(shellLazyPanels, 'fleet', () => html`<fleet-canvas></fleet-canvas>`);
  if (shellLazyPanels.getState('fleet').status !== 'loading') return view;
  const viewMode = hashParams().get('view') === 'card' ? 'card' : 'list';
  return html`
    <style>
      farm-app .fa-fleet-loading {
        padding: 16px;
        animation: fa-late-reveal 200ms step-end;
      }
      @keyframes fa-late-reveal {
        from {
          visibility: hidden;
        }
      }
    </style>
    <div class="fa-fleet-loading">${renderFleetSkeleton('', undefined, viewMode)}</div>
  `;
}
