import { html, nothing } from 'lit';

import '../shared/hydrating-placeholder.js';

import { nativeSessionHref } from '../terminal/split-view-model.js';

import {
  NEEDS_YOU_FILTERS,
  type NeedsYouFilter,
  type NeedsYouItem,
  waitAgeLabel,
} from './needs-you-model.js';

const FILTER_LABELS: Readonly<Record<NeedsYouFilter, string>> = {
  all_urgent: 'All urgent',
  sessions: 'Sessions',
  run_gates: 'Run gates',
  review_learnings: 'Review & learnings',
};

const EMPTY_TEXT: Readonly<Record<NeedsYouFilter, string>> = {
  all_urgent: 'Nothing needs you right now',
  sessions: 'No chats are waiting for you',
  run_gates: 'No runs are waiting for you',
  review_learnings: 'Nothing to review',
};

type FilterCounts = Readonly<Record<NeedsYouFilter, number>>;

export function needsYouSummary(counts: FilterCounts): string {
  const waiting = counts.all_urgent === 1 ? '1 needs you' : `${counts.all_urgent} need you`;
  return counts.review_learnings > 0
    ? `${waiting} · ${counts.review_learnings} to review`
    : waiting;
}

export function renderNeedsYouHeader(
  counts: FilterCounts,
  active: NeedsYouFilter,
  onFilter: (filter: NeedsYouFilter) => void,
  /** One decision opened by its own link: the filters do not apply to it. */
  single: boolean,
) {
  return html`<div class="inbox-header">
    <span class="inbox-title">Needs You</span>
    <span class="ny-summary" data-testid="needs-you-summary">${needsYouSummary(counts)}</span>
    ${single
      ? html`<a class="decision-open-link" href="#decisions" data-testid="needs-you-show-all"
          >Show all</a
        >`
      : html`<div class="ny-chips" role="group" aria-label="Filter">
          ${NEEDS_YOU_FILTERS.map(
            (filter) =>
              html`<button
                type="button"
                class="ny-chip"
                data-testid=${`needs-you-filter-${filter}`}
                aria-pressed=${filter === active ? 'true' : 'false'}
                @click=${() => onFilter(filter)}
              >
                ${FILTER_LABELS[filter]} <span class="ny-chip-count">${counts[filter]}</span>
              </button>`,
          )}
        </div>`}
  </div>`;
}

export function renderNeedsYouSection(filter: NeedsYouFilter, rows: unknown) {
  const learnings = filter === 'review_learnings';
  return html`<section class="ny-section" data-testid=${`needs-you-section-${filter}`}>
    <h2 class="ny-section-title ${learnings ? '' : 'ny-section-title--urgent'}">
      ${learnings ? 'Review & Learnings' : 'Action Required Now'}
    </h2>
    ${rows}
  </section>`;
}

/** Under the urgent list: how much background review waits, one click away. */
export function renderLearningsBucket(count: number, onOpen: () => void) {
  if (count === 0) return nothing;
  return html`<button
    type="button"
    class="ny-bucket-link"
    data-testid="needs-you-learnings-bucket"
    @click=${onOpen}
  >
    Review & Learnings <span class="ny-chip-count">${count}</span>
  </button>`;
}

export function renderNeedsYouEmpty(state: {
  hydrating: boolean;
  missingDecision: boolean;
  /** Global project or machine filters are narrowing the list. */
  filtered: boolean;
  filter: NeedsYouFilter;
}) {
  if (state.hydrating) return html`<farm-hydrating message="Loading decisions…"></farm-hydrating>`;
  return html`<div class="empty-state" data-testid="needs-you-empty">
    <div class="empty-check">&#10003;</div>
    <div class="empty-text">
      ${state.missingDecision
        ? 'This decision is no longer available in the current inbox.'
        : state.filtered
          ? 'Nothing here matches the project and machine filters'
          : EMPTY_TEXT[state.filter]}
    </div>
  </div>`;
}

export function renderNeedsYouBadges(item: NeedsYouItem, nowMs: number) {
  const age = waitAgeLabel(item.sinceMs, nowMs);
  const background = item.source === 'review_learnings';
  return html`<div class="ny-badges">
    ${age
      ? html`<span
          class="ny-badge ${background ? '' : 'ny-badge--age'}"
          data-testid="needs-you-age"
          title=${new Date(item.sinceMs!).toLocaleString()}
          >${background ? `${age} old` : `waiting ${age}`}</span
        >`
      : nothing}
    ${item.node ? html`<span class="ny-badge" title="Machine">${item.node}</span>` : nothing}
    ${item.project ? html`<span class="ny-badge" title="Project">${item.project}</span>` : nothing}
    ${item.kind === 'decision' && item.decision.slotId
      ? html`<span class="ny-badge" title="Slot">${item.decision.slotId}</span>`
      : nothing}
  </div>`;
}

export function needsYouRowHref(item: Exclude<NeedsYouItem, { kind: 'decision' }>): string {
  return item.kind === 'session' ? nativeSessionHref(item.session) : `#run/${item.run.id}`;
}

/** A waiting chat, or a run at a gate that has no decision of its own in the inbox. */
export function renderNeedsYouRow(
  item: Exclude<NeedsYouItem, { kind: 'decision' }>,
  options: { active: boolean; nowMs: number },
) {
  return html`<div
    class="ny-row"
    role="group"
    tabindex="0"
    aria-label=${`${item.kindLabel}: ${item.title}`}
    data-needs-you-key=${item.key}
    ?data-active=${options.active}
  >
    <div class="ny-row-info">
      <div class="ny-row-title">${item.title}</div>
      <div class="ny-row-detail">
        ${item.kind === 'session'
          ? `Waiting for your approval or answer · ${item.session.observedModel || item.session.model || item.session.runner}`
          : 'Stopped at its approval gate until you decide'}
      </div>
      ${renderNeedsYouBadges(item, options.nowMs)}
    </div>
    <a class="ny-open" href=${needsYouRowHref(item)} data-testid="needs-you-open"
      >${item.kind === 'session' ? 'Open chat' : 'Open run'}</a
    >
  </div>`;
}
