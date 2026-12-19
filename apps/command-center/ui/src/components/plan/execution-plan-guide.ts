import { css, html, nothing, type TemplateResult, unsafeCSS } from 'lit';

import { PLAN_GUIDE_STEPS, PLAN_GUIDE_TITLE } from '@farmslot/protocol';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

export interface PlanGuideEdgeRow {
  badge: string;
  relationship: string;
  whenChildStarts: string;
  branchAndSlotBehavior: string;
}

export const PLAN_GUIDE_EDGE_CHEAT_SHEET: readonly PlanGuideEdgeRow[] = [
  {
    badge: '↳ Stack',
    relationship: 'Stacked PR',
    whenChildStarts: 'As soon as the first step passes local review and opens its PR.',
    branchAndSlotBehavior:
      'Branches from the first step, targets its PR, and follows it through updates and merge.',
  },
  {
    badge: '→ After',
    relationship: 'After PR / Review',
    whenChildStarts: 'When the first step finishes its implementation or review.',
    branchAndSlotBehavior:
      'Starts from the default branch on the next free slot while the first step waits for CI without a slot.',
  },
  {
    badge: '⏳ Merge',
    relationship: 'After Merge',
    whenChildStarts: 'Only after the PR of the first step merges.',
    branchAndSlotBehavior:
      'Holds no slot until the merge is seen, then starts from the merged branch.',
  },
  {
    badge: '🔀 Rebase',
    relationship: 'After Rebase',
    whenChildStarts: 'Right away. It finishes only after the PR of the first step merges.',
    branchAndSlotBehavior: 'Updates its branch onto the merged one before completing its PR.',
  },
];

export function planGuideToggleLabel(open: boolean): string {
  return open ? 'Hide guide' : PLAN_GUIDE_TITLE;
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
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: ${unsafeCSS(spacing.sm)};
  }
  @media (max-width: 720px) {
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
  .guide-links summary {
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 700;
    cursor: pointer;
  }
  .guide-links[open] summary {
    margin-bottom: ${unsafeCSS(spacing.sm)};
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
    <section class="guide-card" data-testid="plan-afk-guide" aria-label=${PLAN_GUIDE_TITLE}>
      <div class="guide-head">
        <div>
          <h2 class="guide-title">${PLAN_GUIDE_TITLE}</h2>
          <p class="guide-subtitle">
            A plan is a board of steps. Each step is one task for an agent.
          </p>
        </div>
        <button type="button" class="action-btn" @click=${options.onClose}>Hide guide</button>
      </div>

      <div class="guide-steps" data-testid="plan-guide-steps">
        ${PLAN_GUIDE_STEPS.map(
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

      <details class="guide-links" data-testid="plan-guide-links">
        <summary>Link types</summary>
        <div class="guide-table-wrap">
          <table class="guide-table" data-testid="plan-guide-edge-table">
            <thead>
              <tr>
                <th>Link</th>
                <th>When the next step starts</th>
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
      </details>
    </section>
  `;
}
