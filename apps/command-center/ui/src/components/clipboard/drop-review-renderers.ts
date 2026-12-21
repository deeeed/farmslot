import { html, nothing, type TemplateResult } from 'lit';
import { styleMap } from 'lit/directives/style-map.js';

import { describeDropFinding, DROP_REVIEW_SANDBOX } from '@farmslot/protocol';

import type { DropAnnotationsController } from './drop-annotations-controller.js';
import type {
  DropCheckState,
  DropFindingRow,
  DropReviewController,
} from './drop-review-controller.js';

const CHECKS: Record<DropCheckState, string> = {
  complete: 'checked',
  checking: 'checking…',
  nodes: 'not checked: too many elements',
  time: 'not checked: took too long',
  unstable: 'not checked: the page keeps moving',
  findings: 'partly checked: too many issues',
};

/** The static copy shown over the live preview in Inspect mode, and what it is. */
export function renderReviewFrame(review: DropReviewController): TemplateResult {
  const { visible, width } = review;
  return html`<div class="dn-review" data-testid="dn-review">
    <div class="dn-review-bar" data-testid="dn-review-label">
      <span><strong>Static copy.</strong> Scripts are off; use Pin for what they add.</span>
      ${width
        ? html`<button class="btn" data-testid="dn-review-fit" @click=${() => review.fit()}>
            ${Math.round(width)} px · Fit
          </button>`
        : nothing}
      ${review.notice
        ? html`<span role="status" data-testid="dn-review-notice">${review.notice}</span>`
        : nothing}
    </div>
    <div class="dn-review-view">
      ${visible?.error
        ? html`<div class="error" role="alert" data-testid="dn-review-error">
            ${visible.error}
            <button class="btn" @click=${() => review.recheck()}>Retry</button>
          </div>`
        : visible?.url
          ? html`<iframe
              class="frame"
              data-review="visible"
              data-testid="dn-review-frame"
              ?data-held=${width !== undefined}
              style=${styleMap(width ? { width: `${width}px` } : {})}
              sandbox=${DROP_REVIEW_SANDBOX}
              referrerpolicy="no-referrer"
              title="Static copy for inspecting"
              @load=${visible.loaded}
              src=${visible.url}
            ></iframe>`
          : html`<div class="empty">Loading static copy…</div>`}
    </div>
  </div>`;
}

/** The offscreen copy that is laid out at one missing width after another. */
export function renderCheckerFrame(review: DropReviewController): TemplateResult | typeof nothing {
  const { checker, checkWidth, checkHeight } = review;
  if (!checker?.url) return nothing;
  return html`<div class="dn-checker" aria-hidden="true" inert>
    <iframe
      data-review="checker"
      data-testid="dn-checker-frame"
      style=${styleMap({ width: `${checkWidth}px`, height: `${checkHeight}px` })}
      sandbox=${DROP_REVIEW_SANDBOX}
      referrerpolicy="no-referrer"
      tabindex="-1"
      title="Layout check"
      @load=${checker.loaded}
      src=${checker.url}
    ></iframe>
  </div>`;
}

function rowState({ entry, status, unverified }: DropFindingRow): string {
  if (status === 'resolved')
    return unverified
      ? 'Resolved in an earlier version, not verified on this version'
      : 'Resolved in this version';
  const parts = [];
  if (status === 'queued') parts.push('In your notes');
  if (status === 'sent') parts.push('Sent');
  else if (entry.sentSha && !unverified) parts.push('Sent before, still here');
  if (unverified) parts.push('not verified on this version');
  return parts.join(', ');
}

function renderFinding(ctrl: DropAnnotationsController, row: DropFindingRow) {
  const { review } = ctrl;
  const { entry, status } = row;
  const { key, finding } = entry;
  const { box, px } = finding;
  const state = rowState(row);
  return html`<li
    class="dn-finding"
    data-testid="dn-finding"
    data-status=${status}
    data-rule=${finding.rule}
    data-width=${finding.width}
    ?data-unverified=${row.unverified}
  >
    <label>
      ${status === 'open' || status === 'sent'
        ? html`<input
            type="checkbox"
            data-testid="dn-finding-select"
            .checked=${review.selected.has(key)}
            @change=${(event: Event) =>
              event.target instanceof HTMLInputElement && review.select(key, event.target.checked)}
          />`
        : nothing}
      <span
        >${describeDropFinding(finding)}
        <span class="dn-evidence" data-testid="dn-finding-evidence"
          >${px} px · ${box.width} × ${box.height} px at ${box.x},
          ${box.y}${state ? ` · ${state}` : ''}</span
        ></span
      >
    </label>
    ${status === 'resolved'
      ? nothing
      : html`<button
          class="btn"
          data-testid="dn-finding-reveal"
          @click=${() => ctrl.revealFinding(entry)}
        >
          Reveal
        </button>`}
    ${status === 'open' || status === 'resolved'
      ? html`<button
          class="btn"
          data-testid="dn-finding-dismiss"
          title=${status === 'open' ? 'Hide until the drop changes' : 'Done with this issue'}
          @click=${() => review.dismiss(key)}
        >
          Dismiss
        </button>`
      : nothing}
  </li>`;
}

/** Layout issues by width, with their pixels: reveal, dismiss for this version, or queue. */
export function renderLayoutDrawer(
  ctrl: DropAnnotationsController,
): TemplateResult | typeof nothing {
  const { review } = ctrl;
  if (!review.drawerShown) return nothing;
  const rows = review.rows.filter(({ status }) => status !== 'dismissed');
  const dismissed = review.rows.length - rows.length;
  const issues = rows.filter(({ status }) => status !== 'resolved').length;
  const widths = [...new Set(rows.map(({ entry }) => entry.finding.width))];
  const stuck = review.widths.some(({ state }) => state !== 'complete' && state !== 'checking');
  return html`<section class="dn-layout" data-testid="dn-layout" aria-label="Layout issues">
    <div class="dn-row">
      <button
        class="btn"
        data-testid="dn-layout-toggle"
        aria-expanded=${review.drawerOpen}
        @click=${() => review.toggleDrawer()}
      >
        ${issues} layout ${issues === 1 ? 'issue' : 'issues'} ${review.drawerOpen ? '▾' : '▸'}
      </button>
      <span class="dn-grow dn-where" role="status" data-testid="dn-layout-checks"
        >${review.widths
          .map(({ width, state }) => `${width} px ${CHECKS[state]}`)
          .join(' · ')}</span
      >
      ${stuck
        ? html`<button class="btn" data-testid="dn-recheck" @click=${() => review.recheck()}>
            Check again
          </button>`
        : nothing}
      ${dismissed
        ? html`<button
            class="btn"
            data-testid="dn-restore-dismissed"
            @click=${() => review.restoreDismissed()}
          >
            Show ${dismissed} dismissed
          </button>`
        : nothing}
      ${review.selected.size
        ? html`<button
            class="btn primary"
            data-testid="dn-queue-selected"
            @click=${() => ctrl.queueSelected()}
          >
            Queue selected (${review.selected.size})
          </button>`
        : nothing}
    </div>
    ${review.drawerOpen && rows.length
      ? html`<ul class="dn-findings">
          ${widths.map(
            (width) =>
              html`<li class="dn-findings-width">${width} px</li>
                ${rows
                  .filter(({ entry }) => entry.finding.width === width)
                  .map((row) => renderFinding(ctrl, row))}`,
          )}
        </ul>`
      : nothing}
  </section>`;
}
