import { html, nothing } from 'lit';

import type { EvalSuiteCapSummary, QueueItem } from '@farmslot/protocol';

/**
 * The eval groups the plan queue shows. A project filter keeps the groups with a cell in view, and
 * paused groups with nothing queued, which no project owns.
 */
export function visibleCapGroups(
  groups: readonly EvalSuiteCapSummary[],
  items: readonly QueueItem[],
  filtered: boolean,
): EvalSuiteCapSummary[] {
  if (!filtered) return [...groups];
  const shown = new Set(items.map((item) => item.evalCell?.capGroupId.trim()));
  return groups.filter((group) => shown.has(group.capGroupId) || group.queued === 0);
}

const usageText = (group: EvalSuiteCapSummary) =>
  [
    `${group.queued} queued`,
    `${group.active + group.dispatching} running`,
    `up to ${group.cap} at once`,
  ].join(' · ');

/** Eval groups in the queue, each with its one pause or resume button. */
export function renderPlanCapGroups(input: {
  groups: readonly EvalSuiteCapSummary[];
  busyKey: string;
  ready: boolean;
  setPaused: (group: EvalSuiteCapSummary, paused: boolean) => void;
}) {
  if (!input.groups.length) return nothing;
  return html`
    <div class="lane-title">Eval groups (${input.groups.length})</div>
    <div class="lane-rows">
      ${input.groups.map((group) => {
        const name = group.suiteId || group.capGroupId;
        const paused = group.paused === true;
        return html`
          <div
            class=${`lane-row ${paused ? 'restore' : ''}`}
            data-testid="plan-cap-group"
            data-cap-group=${group.capGroupId}
          >
            <div class="lane-main">
              <span class="lane-name">${name}</span>
              <span class="lane-meta"
                >${usageText(group)}${paused ? ' · nothing starts until you resume' : ''}</span
              >
            </div>
            <div class="lane-actions">
              ${paused ? html`<span class="pill restore">Paused</span>` : nothing}
              <button
                type="button"
                class=${`action-btn ${paused ? 'primary' : ''}`}
                data-testid="plan-cap-group-toggle"
                aria-label=${`${paused ? 'Resume' : 'Pause'} ${name}`}
                ?disabled=${!input.ready || input.busyKey === `cap:${group.capGroupId}`}
                @click=${() => input.setPaused(group, !paused)}
              >
                ${paused ? 'Resume' : 'Pause'}
              </button>
            </div>
          </div>
        `;
      })}
    </div>
  `;
}
