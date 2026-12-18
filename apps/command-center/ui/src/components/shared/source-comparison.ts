import { css, html, nothing, unsafeCSS } from 'lit';

import type { SourceIntendedResolvedView } from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';

/** Resolved side of one source: commit, local patch over its base, tree and lock digests. */
export function sourceResolvedLabel(comparison: SourceIntendedResolvedView): string {
  const resolved = comparison.resolved;
  if (!resolved) return 'unresolved';
  return [
    `commit ${resolved.commit.slice(0, 8)}`,
    resolved.patchSha256
      ? `local-patch:${resolved.patchSha256.slice(0, 12)} over ${(resolved.baseCommit ?? resolved.commit).slice(0, 8)}`
      : '',
    resolved.treeDigest ? `tree ${resolved.treeDigest.slice(0, 12)}` : '',
    resolved.lockDigest ? `lock ${resolved.lockDigest.slice(0, 12)}` : '',
  ]
    .filter(Boolean)
    .join(', ');
}

export function renderSourceComparison(sourceId: string, comparison: SourceIntendedResolvedView) {
  return html`<div
    class="comparison"
    data-state=${comparison.state}
    data-testid="source-${sourceId}-comparison"
  >
    <p class="facts">
      <span class="state">${comparison.state}</span>
      ${comparison.intended} -> ${sourceResolvedLabel(comparison)}
      ${comparison.containsLocalPatch
        ? html`<span class="local-patch" data-testid="source-${sourceId}-local-patch"
            >local patch</span
          >`
        : nothing}
      ${comparison.resolved?.lockDigest
        ? html`<span class="execution" data-execution=${comparison.execution}
            >${comparison.execution === 'verified' ? 'node verified' : 'receipt pending'}</span
          >`
        : nothing}
    </p>
    ${comparison.drift.map((reason) => html`<p class="facts error">${reason}</p>`)}
  </div>`;
}

export const sourceComparisonStyles = css`
  .comparison {
    border-left: 3px solid ${unsafeCSS(colors.bgCardHover)};
    padding-left: 8px;
  }
  .comparison[data-state='drift'] {
    border-left-color: ${unsafeCSS(colors.statusFail)};
  }
  .comparison .state,
  .comparison .local-patch {
    margin-right: 6px;
    padding: 0 5px;
    border: 1px solid currentColor;
    border-radius: 4px;
    text-transform: uppercase;
    font-size: 10px;
  }
  .comparison[data-state='match'] .state {
    color: ${unsafeCSS(colors.statusOk)};
  }
  .comparison[data-state='pending'] .state {
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .comparison[data-state='drift'] .state {
    color: ${unsafeCSS(colors.statusFail)};
  }
  .comparison .local-patch {
    margin: 0 0 0 6px;
    color: ${unsafeCSS(colors.statusWarn)};
  }
  .comparison .execution {
    margin-left: 6px;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .comparison .execution[data-execution='verified'] {
    color: ${unsafeCSS(colors.statusOk)};
  }
`;
