// The minimized compact queue: how much is queued, for what, and which item is next.
import { html, nothing } from 'lit';

import { projectColor } from '@farmslot/theme';

import { renderRunnerModelBadge } from '../shared/runner-model-badge-render.js';

import type { queueSummary } from './dispatch-queue-panel-model.js';

export function renderProjectPill(project: string, count?: number) {
  return html`<span
    class="project-pill"
    data-testid="queue-project"
    style="--project-color:${projectColor(project)}"
    title=${`Project: ${project}`}
    >${project}${count === undefined ? '' : ` ×${count}`}</span
  >`;
}

export function renderQueueToggle(minimized: boolean, title: string, onToggle: () => void) {
  const action = minimized ? 'Expand' : 'Minimize';
  return html`<button
    data-testid="queue-toggle"
    aria-expanded=${minimized ? 'false' : 'true'}
    aria-label=${`${action} ${title}`}
    @click=${onToggle}
  >
    ${action}
  </button>`;
}

export function renderQueueSummary(summary: ReturnType<typeof queueSummary>, onExpand: () => void) {
  return html`<div class="summary" data-testid="queue-summary">
    <div class="arm-badges">
      <strong>${summary.total} queued</strong>
      ${summary.projects.map(({ value, count }) => renderProjectPill(value, count))}
      ${summary.engines.map(
        ({ value, count }) =>
          html`<span class="engine-count">${renderRunnerModelBadge(value, '')} ×${count}</span>`,
      )}
      ${summary.waiting
        ? html`<span class="meta warn">${summary.waiting} waiting for a slot</span>`
        : nothing}
    </div>
    <div class="summary-next">
      <span class="label" title=${summary.next}>Next: ${summary.next}</span>
      ${summary.more ? html`<span class="meta">+${summary.more} more</span>` : nothing}
      <button data-testid="queue-show-all" @click=${onExpand}>Show all ${summary.total}</button>
    </div>
  </div>`;
}
