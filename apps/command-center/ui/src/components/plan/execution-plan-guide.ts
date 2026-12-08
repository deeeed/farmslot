import { css, html, nothing, type TemplateResult, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

export interface PlanGuideStep {
  step: number;
  title: string;
  description: string;
}

export interface PlanGuideEdgeRow {
  badge: string;
  relationship: string;
  whenChildStarts: string;
  branchAndSlotBehavior: string;
}

export const PLAN_GUIDE_WORKFLOW_STEPS: readonly PlanGuideStep[] = [
  {
    step: 1,
    title: 'Drop or split tickets',
    description: 'Queue tickets or split one large change into small, testable stacked PRs.',
  },
  {
    step: 2,
    title: 'Order slots & dependencies',
    description:
      'Arrange tasks across your available slots and link prerequisite or stacked edges.',
  },
  {
    step: 3,
    title: 'Enable AFK slot multiplexing',
    description:
      'Each slot implements, reviews, opens the PR, parks into 0-slot CI watch, and immediately starts the next task (even with 1–2 slots).',
  },
  {
    step: 4,
    title: 'Triage the morning digest',
    description: 'Review clean PR stacks, resolve any decision holds, and merge green work.',
  },
];

export const PLAN_GUIDE_EDGE_CHEAT_SHEET: readonly PlanGuideEdgeRow[] = [
  {
    badge: '↳ Stack',
    relationship: 'Stacked PR',
    whenChildStarts: 'As soon as parent passes local review and opens its PR.',
    branchAndSlotBehavior:
      'Branches off parent HEAD, targets parent PR, and auto-restacks/retargets on parent updates or merge.',
  },
  {
    badge: '→ After',
    relationship: 'After PR / Review',
    whenChildStarts: 'When the upstream run completes its implementation or review gate.',
    branchAndSlotBehavior:
      'Starts on the default base branch on the next free slot while upstream parks in 0-slot CI watch.',
  },
  {
    badge: '⏳ Merge',
    relationship: 'After Merge',
    whenChildStarts: 'Only after the upstream PR merges into its target branch.',
    branchAndSlotBehavior:
      'Stays off-slot until periodic graph sync observes the merge, then dispatches onto the merged base.',
  },
  {
    badge: '🔀 Rebase',
    relationship: 'After Rebase',
    whenChildStarts: 'Child can run in parallel, while final completion waits for upstream merge.',
    branchAndSlotBehavior:
      'Auto-queues a rebase/update-branch pass onto the merged base before completing the PR.',
  },
];

export function planGuideToggleLabel(open: boolean): string {
  return open ? 'Hide guide' : '? How Plan & AFK work';
}

export function nextPlanGuideOpenState(currentOpen: boolean): boolean {
  return !currentOpen;
}

export const executionPlanGuideStyles = css`
  .guide-toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 11px;
    border-radius: ${unsafeCSS(radii.sm)};
    border: 1px solid ${unsafeCSS(colors.textMuted)}38;
    background: ${unsafeCSS(colors.bgSurface)};
    color: ${unsafeCSS(colors.textSecondary)};
    font: inherit;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 700;
    cursor: pointer;
  }
  .guide-toggle:hover,
  .guide-toggle[aria-expanded='true'] {
    border-color: ${unsafeCSS(colors.accent)};
    color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.accent)}18;
  }
  .guide-card {
    border: 1px solid ${unsafeCSS(colors.accent)}44;
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgCard)};
    padding: ${unsafeCSS(spacing.md)};
    display: grid;
    gap: ${unsafeCSS(spacing.md)};
  }
  .guide-head {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.sm)};
  }
  .guide-title {
    margin: 0;
    font-size: ${unsafeCSS(fonts.sizeSm)};
    font-weight: 800;
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .guide-subtitle {
    margin: 3px 0 0;
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    line-height: 1.45;
  }
  .guide-steps {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: ${unsafeCSS(spacing.sm)};
  }
  @media (max-width: 960px) {
    .guide-steps {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }
  @media (max-width: 560px) {
    .guide-steps {
      grid-template-columns: 1fr;
    }
  }
  .guide-step-card {
    display: grid;
    align-content: start;
    gap: 5px;
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
    border-radius: ${unsafeCSS(radii.sm)};
    border: 1px solid ${unsafeCSS(colors.textMuted)}28;
    background: ${unsafeCSS(colors.bgSurface)};
  }
  .guide-step-num {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 20px;
    height: 20px;
    border-radius: 999px;
    background: ${unsafeCSS(colors.accent)}22;
    border: 1px solid ${unsafeCSS(colors.accent)}66;
    color: ${unsafeCSS(colors.accent)};
    font-size: 11px;
    font-weight: 800;
  }
  .guide-step-head {
    display: flex;
    align-items: center;
    gap: 8px;
    color: ${unsafeCSS(colors.textPrimary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 700;
  }
  .guide-step-desc {
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: 11px;
    line-height: 1.45;
  }
  .guide-table-wrap {
    overflow-x: auto;
    border: 1px solid ${unsafeCSS(colors.textMuted)}24;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgSurface)};
  }
  .guide-table {
    width: 100%;
    border-collapse: collapse;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    text-align: left;
  }
  .guide-table th {
    padding: 8px 10px;
    border-bottom: 1px solid ${unsafeCSS(colors.textMuted)}28;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 10px;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }
  .guide-table td {
    padding: 8px 10px;
    border-bottom: 1px solid ${unsafeCSS(colors.textMuted)}18;
    color: ${unsafeCSS(colors.textSecondary)};
    vertical-align: top;
    line-height: 1.45;
  }
  .guide-table tr:last-child td {
    border-bottom: none;
  }
  .guide-edge-rel {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    color: ${unsafeCSS(colors.textPrimary)};
    font-weight: 700;
    white-space: nowrap;
  }
  .guide-edge-pill {
    display: inline-block;
    padding: 2px 7px;
    border-radius: 999px;
    border: 1px solid ${unsafeCSS(colors.accent)}55;
    background: #0b1220;
    color: ${unsafeCSS(colors.accent)};
    font-size: 10px;
    font-weight: 700;
  }
`;

export function renderExecutionPlanGuide(options: {
  open: boolean;
  onClose: () => void;
}): TemplateResult | typeof nothing {
  if (!options.open) return nothing;
  return html`
    <section class="guide-card" data-testid="plan-afk-guide" aria-label="How Plan and AFK work">
      <div class="guide-head">
        <div>
          <h2 class="guide-title">How Plan &amp; AFK work</h2>
          <p class="guide-subtitle">
            Ship 8–10 PRs overnight on 1–2 physical slots using free-slot auto-parking, detached
            0-slot CI watch, restore priority, and stacked PR dependencies.
          </p>
        </div>
        <button type="button" class="action-btn" @click=${options.onClose}>Hide guide</button>
      </div>

      <div class="guide-steps" data-testid="plan-guide-steps">
        ${PLAN_GUIDE_WORKFLOW_STEPS.map(
          (item) => html`
            <div class="guide-step-card">
              <div class="guide-step-head">
                <span class="guide-step-num">${item.step}</span>
                <span>${item.title}</span>
              </div>
              <div class="guide-step-desc">${item.description}</div>
            </div>
          `,
        )}
      </div>

      <div class="guide-table-wrap">
        <table class="guide-table" data-testid="plan-guide-edge-table">
          <thead>
            <tr>
              <th>Relationship</th>
              <th>When child starts</th>
              <th>Branch &amp; slot behavior</th>
            </tr>
          </thead>
          <tbody>
            ${PLAN_GUIDE_EDGE_CHEAT_SHEET.map(
              (row) => html`
                <tr>
                  <td>
                    <span class="guide-edge-rel">
                      <span class="guide-edge-pill">${row.badge}</span>
                      <span>${row.relationship}</span>
                    </span>
                  </td>
                  <td>${row.whenChildStarts}</td>
                  <td>${row.branchAndSlotBehavior}</td>
                </tr>
              `,
            )}
          </tbody>
        </table>
      </div>
    </section>
  `;
}
