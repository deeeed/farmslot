import { css, html, nothing, unsafeCSS } from 'lit';

import { isSkillOnlyRun, type RunListRow } from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';

import { renderEvalRunBadge } from './eval-run-badge.js';

export const skillOnlyBadgeStyles = css`
  .skill-only-badge {
    display: inline-block;
    padding: 1px 6px;
    border: 1px solid ${unsafeCSS(colors.textSecondary)};
    border-radius: 4px;
    background: ${unsafeCSS(colors.bgSurface)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-size: 10px;
    font-weight: 700;
    white-space: nowrap;
    vertical-align: middle;
  }
`;

/** Marks work a skill did with no gateway run (ADR-039 Amendment 14). */
export function renderSkillOnlyBadge(run: Pick<RunListRow, 'importProvenance'>) {
  if (!isSkillOnlyRun(run)) return nothing;
  return html`<span
    class="badge skill-only-badge"
    data-testid="skill-only-badge"
    title="Imported from a skill task that ran without a gateway. It never counts on a benchmark."
    >Skill-only</span
  >`;
}

/** The one badge a run row has room for. An imported skill-only run is never an eval trial. */
export function renderRunOriginBadge(run: RunListRow, flowSaysEval: boolean) {
  return isSkillOnlyRun(run) ? renderSkillOnlyBadge(run) : renderEvalRunBadge(run, flowSaysEval);
}
