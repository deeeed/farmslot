import { html, nothing, type TemplateResult } from 'lit';

import {
  collectMonitoredPRsForPlan,
  type PlanMonitoredPRProjection,
  type PRMonitor,
  type WorkGraphProjection,
} from '@farmslot/protocol';

/** Overview group for 0-slot monitored PRs (moved out of `work-graph-overview.ts`). */
export function renderPlanMonitoredPRSection(options: {
  monitors: readonly PRMonitor[];
  graphs: readonly WorkGraphProjection[];
  selectedProjects?: readonly string[];
}): TemplateResult | typeof nothing {
  const items = collectMonitoredPRsForPlan(options);
  if (!items.length) return nothing;
  const label = (item: PlanMonitoredPRProjection, zero: string, fallback: string) =>
    item.isZeroSlot ? zero : item.lifecycle === 'paused' ? 'Paused' : fallback;
  return html`
    <section class="multi-graph-group" data-testid="plan-monitored-prs-section">
      <div class="multi-graph-group-head">
        <span>0-Slot Monitored PRs</span>
        <span class="multi-graph-group-count">${items.length}</span>
      </div>
      <div class="multi-graph-grid">
        ${items.map(
          (item) => html`
            <article
              class="multi-graph-card"
              data-testid=${`plan-monitored-pr-card-${item.monitorId}`}
            >
              <div class="multi-graph-card-head">
                <div>
                  <a
                    class="multi-graph-card-title"
                    data-testid=${`plan-monitored-pr-link-${item.monitorId}`}
                    href=${item.prsRouteHash}
                  >
                    ${item.repo}#${item.prNumber}: ${item.title}
                  </a>
                  <div class="multi-graph-card-meta">
                    <span>${item.project ?? 'Monitored'}</span>
                    <span>/</span>
                    <span>${label(item, '0 slots', 'Active run')}</span>
                    <span>/</span>
                    <span>${item.workspaceFootprintLabel}</span>
                  </div>
                </div>
                <span class=${`badge ${item.openIncidentCount > 0 ? 'waiting-for-slot' : 'ready'}`}>
                  ${item.openIncidentCount > 0
                    ? `${item.openIncidentCount} issue${item.openIncidentCount === 1 ? '' : 's'}`
                    : label(item, '0-slot clean', 'Monitored')}
                </span>
              </div>
              <div class="multi-graph-pills">
                <span class="multi-graph-pill">
                  <span
                    class=${`multi-graph-pill-dot ${item.openIncidentCount > 0 ? 'warn' : 'ok'}`}
                  ></span>
                  <span class="multi-graph-pill-title">
                    ${item.activeTierShortLabel
                      ? `Repair Tier ${item.activeTierShortLabel}${item.activeRepairState ? ` (${item.activeRepairState})` : ''}`
                      : 'Monitoring idle'}
                  </span>
                </span>
              </div>
              <div class="multi-graph-card-actions">
                <a
                  class="canvas-inventory-toggle accent"
                  data-testid=${`plan-monitored-pr-prs-btn-${item.monitorId}`}
                  href=${item.prsRouteHash}
                  >Open in #prs</a
                >
                ${item.repairRunRouteHash
                  ? html`<a
                      class="canvas-inventory-toggle"
                      data-testid=${`plan-monitored-pr-run-btn-${item.monitorId}`}
                      href=${item.repairRunRouteHash}
                      >Repair run</a
                    >`
                  : nothing}
              </div>
            </article>
          `,
        )}
      </div>
    </section>
  `;
}
