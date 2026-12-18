import { html, nothing, type TemplateResult } from 'lit';

import type { WorkGraphProjection, WorkNode } from '@farmslot/protocol';
import { livePlanTargetRoute, workGraphNodeLinks } from '@farmslot/protocol';

import './work-graph-goal-bar.js';

/** Inspector links for a session node: chat, run and slot, each one click away. */
export function renderWorkGraphSessionLinks(node: WorkNode): TemplateResult | typeof nothing {
  const links = node.kind === 'session' ? workGraphNodeLinks(node) : [];
  if (!links.length) return nothing;
  return html`<div class="dispatch-actions" data-testid="work-graph-session-links">
    ${links.map(
      (link) =>
        html`<a
          class="secondary-link"
          href=${livePlanTargetRoute(link.target)}
          data-testid=${`work-graph-session-link-${link.kind}`}
          >${link.label}</a
        >`,
    )}
  </div>`;
}

export function renderWorkGraphGoalBar(graph: WorkGraphProjection, disabled: boolean) {
  return html`<work-graph-goal-bar .graph=${graph} ?disabled=${disabled}></work-graph-goal-bar>`;
}
