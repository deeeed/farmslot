import { css, html, nothing, type TemplateResult, unsafeCSS } from 'lit';

import { colors } from '../../styles/theme-tokens.js';
import { createLazyViewRegistry } from '../../utils/lazy-views.js';
import { standaloneRunDetailHash } from '../runs/run-detail-url-state.js';
import { renderLazyView } from '../shared/lazy-view-renderer.js';
import {
  inventoryShowsDetail,
  inventoryShowsList,
  renderWorkInventoryDetailClose,
  renderWorkInventoryLayout,
} from '../shared/work-inventory-table.js';

export const planRunLazyView = createLazyViewRegistry<'run'>({
  run: {
    label: 'Run',
    tagName: 'run-detail',
    load: () => import('../runs/run-detail.js'),
  },
});

export const planRunPanelStyles = css`
  .plan-run-actions {
    align-items: center;
    display: flex;
    gap: 8px;
    justify-content: space-between;
  }
  .plan-run-full-link {
    color: ${unsafeCSS(colors.accent)};
    font-size: 11px;
    text-decoration: none;
  }
  .plan-run-full-link:hover {
    text-decoration: underline;
  }
  .plan-run-full-link:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accent)};
    outline-offset: 2px;
  }
  run-detail {
    display: block;
    min-width: 0;
  }
  /* The run stays beside the row that opened it while either side scrolls. */
  .work-inventory-layout.split[data-testid='plan-run-layout'] > .work-inventory-detail-slot {
    align-self: start;
    max-height: calc(var(--plan-view-height, 100vh) - var(--plan-sticky-top) - 72px);
    overflow: auto;
    position: sticky;
    top: var(--plan-sticky-top);
  }
`;

/** The `#plan` content with the selected run beside it, as in the runs inventory. */
export function renderPlanRunSplit(options: {
  content: TemplateResult;
  runId: string;
  narrow: boolean;
  onClose: () => void;
}): TemplateResult {
  const layout = { hasSelection: Boolean(options.runId), narrowViewport: options.narrow };
  const showDetail = inventoryShowsDetail(layout);
  return renderWorkInventoryLayout({
    list: options.content,
    detail: showDetail
      ? html`<div class="plan-run-actions">
            ${renderWorkInventoryDetailClose({
              layout,
              testId: 'plan-run-close',
              onBack: options.onClose,
              onClose: options.onClose,
            })}
            <a
              class="plan-run-full-link"
              data-testid="plan-run-open-full"
              href=${standaloneRunDetailHash(options.runId)}
              >Open full ↗</a
            >
          </div>
          ${renderLazyView(
            planRunLazyView,
            'run',
            () => html`<run-detail .runId=${options.runId} embedded></run-detail>`,
          )}`
      : nothing,
    showList: inventoryShowsList(layout),
    showDetail,
    testId: 'plan-run-layout',
  });
}
