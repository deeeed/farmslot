import { html, nothing } from 'lit';

import { formatBytes as formatBytesShared } from '@farmslot/protocol/format';

import type { EvalCaseCatalogItem } from './eval-suite-helpers.js';

function formatBytes(bytes: number | undefined): string {
  return formatBytesShared(bytes, { maxUnit: 'MB' });
}

export function renderEvalPreviewLinks(preview: EvalCaseCatalogItem) {
  const links = [
    ...(preview.prUrl
      ? [
          {
            label: preview.prNumber ? `Open PR #${preview.prNumber}` : 'Open PR',
            href: preview.prUrl,
            external: true,
          },
        ]
      : []),
    ...(preview.runHref
      ? [
          {
            label: `Open run ${preview.runId?.slice(0, 8) ?? ''}`.trim(),
            href: preview.runHref,
            external: false,
          },
        ]
      : []),
    ...(preview.familyHref
      ? [{ label: 'Open evidence / family', href: preview.familyHref, external: false }]
      : []),
    ...(preview.packagePath ? [{ label: 'Package path', href: '', external: false }] : []),
  ];
  if (links.length === 0 && !preview.packagePath) return nothing;
  return html`
    <div class="preview-link-row">
      ${links
        .filter((link) => link.href)
        .map(
          (link) => html`
            <a
              class="preview-link"
              href=${link.href}
              target=${link.external ? '_blank' : nothing}
              rel=${link.external ? 'noopener noreferrer' : nothing}
              >${link.label}</a
            >
          `,
        )}
      ${preview.packagePath ? html`<code>${preview.packagePath}</code>` : nothing}
    </div>
  `;
}

export function renderEvalPreviewStats(preview: EvalCaseCatalogItem) {
  const diff = preview.diffStat;
  return html`
    <div class="preview-stat-grid">
      <div class="preview-stat">
        <strong>${diff ? diff.files : '—'}</strong><span>files edited</span>${diff
          ? html`<small>+${diff.additions} -${diff.deletions}</small>`
          : html`<small>diff not captured</small>`}
      </div>
      <div class="preview-stat">
        <strong>${preview.artifactCount ?? 0}</strong><span>artifacts</span
        ><small>${formatBytes(preview.artifactBytes)}</small>
      </div>
      <div class="preview-stat">
        <strong>${preview.visualEvidenceCount ?? 0}</strong><span>visual evidence</span
        ><small>screens / video</small>
      </div>
      <div class="preview-stat">
        <strong>${preview.validationEvidenceCount ?? 0}</strong><span>validation</span
        ><small>reports / recipes</small>
      </div>
      <div class="preview-stat">
        <strong>${preview.reviewEvidenceCount ?? 0}</strong><span>review</span
        ><small>review / comments</small>
      </div>
    </div>
  `;
}
