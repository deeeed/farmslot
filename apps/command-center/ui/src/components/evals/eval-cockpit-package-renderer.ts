import { html, nothing } from 'lit';

import { evalComparisonEligibility, evalReviewOutputText } from '@farmslot/protocol';

import { formatDuration } from '../runs/run-utils.js';

import {
  evalPackageHarnessModel,
  filterPackageRowsByHarness,
  groupPackageRowsByHarnessModel,
  type PackageRow,
} from './eval-cockpit-model.js';

export interface EvalCockpitPackageMatrixOptions {
  harnessFilter?: string;
  groupByHarnessModel?: boolean;
  onHarnessFilterChange?: (harnessId: string) => void;
  onGroupByChange?: (grouped: boolean) => void;
}

function renderPackageRow(row: PackageRow) {
  const eligibility = evalComparisonEligibility(row);
  const included = eligibility.status === 'eligible';
  const unavailable = eligibility.status === 'pending' ? 'pending' : 'Excluded';
  const hm = evalPackageHarnessModel(row);
  return html`
    <div class="package-row">
      <span
        ><strong>${row.label ?? row.strategyId ?? row.caseId ?? row.packageId}</strong><br /><small
          >${row.role} · ${row.packageId.slice(0, 12)}</small
        ></span
      >
      <span data-testid="eval-package-harness-model">
        ${row.role === 'reference'
          ? html`<small>Reference baseline</small>`
          : html`<span class="harness-model-cell">
              <span
                class="harness-badge ${hm.inferred ? 'inferred' : ''}"
                title=${hm.inferred
                  ? 'Inferred from historical record (no harnessProfile receipt)'
                  : hm.harnessLabel}
                >${hm.harnessId}${hm.extensionVersion ? ` v${hm.extensionVersion}` : ''}</span
              >
              <span class="harness-sep">×</span>
              <strong>${hm.model}</strong>
            </span>`}
        <br /><small>${row.axes?.template?.hash || row.axes?.template?.path || 'template —'}</small>
      </span>
      <span
        >${included ? row.status : eligibility.status}${!included
          ? html`<br /><small>${eligibility.reason}</small>`
          : row.missingData.length
            ? html`<br /><small>${row.missingData.slice(0, 2).join(', ')}</small>`
            : nothing}</span
      >
      <span
        >${!included
          ? 'Excluded'
          : row.diff.available
            ? `${row.diff.files} files · +${row.diff.additions} -${row.diff.deletions}`
            : (row.diff.missingReason ?? 'pending')}</span
      >
      <span
        >${included
          ? html`${row.validationEvidenceCount} validation · ${row.visualEvidenceCount} visual ·
            ${row.reviewEvidenceCount}
            review${row.reviewOutput
              ? html`<br /><small>${evalReviewOutputText(row.reviewOutput)}</small>`
              : nothing}`
          : unavailable}</span
      >
      <span
        >${!included
          ? 'Excluded'
          : row.metrics?.durationMs != null
            ? formatDuration(row.metrics.durationMs)
            : 'pending'}${included && row.metrics?.costEstimate != null
          ? html`<br /><small>$${row.metrics.costEstimate.toFixed(2)}</small>`
          : nothing}</span
      >
      <span
        >${row.runId
          ? html`<a href=${`#run/${row.runId}`}>${row.runId.slice(0, 8)}</a>`
          : '—'}</span
      >
    </div>
  `;
}

export function renderEvalCockpitPackageMatrix(
  rows: readonly PackageRow[],
  options: EvalCockpitPackageMatrixOptions = {},
) {
  if (!rows.length)
    return html`<div class="eval-muted">
      Launch a local suite or load mock results to see package comparison rows.
    </div>`;
  const harnessFilter = options.harnessFilter ?? '';
  const grouped = options.groupByHarnessModel ?? true;
  const harnessIds = [
    ...new Set([
      ...rows
        .filter((row) => row.role !== 'reference')
        .map((row) => evalPackageHarnessModel(row).harnessId),
      ...(harnessFilter ? [harnessFilter] : []),
    ]),
  ].sort();
  const filteredRows = filterPackageRowsByHarness(rows, harnessFilter);
  const groups = grouped ? groupPackageRowsByHarnessModel(filteredRows) : null;
  return html`
    <section class="eval-panel" data-testid="eval-package-matrix">
      <div class="eval-panel-head">
        <div>
          <div class="eval-panel-title">Package comparison</div>
          <div class="eval-muted">
            Rows compare result packages by Harness × Model, not live runs. A run link is only the
            trial that produced the package.
          </div>
        </div>
        ${options.onHarnessFilterChange || options.onGroupByChange
          ? html`<div class="package-controls">
              ${options.onHarnessFilterChange && harnessIds.length > 0
                ? html`<label class="package-harness-filter">
                    Harness
                    <select
                      data-testid="eval-package-harness-filter"
                      @change=${(event: Event) =>
                        options.onHarnessFilterChange?.((event.target as HTMLSelectElement).value)}
                    >
                      <option value="" .selected=${!harnessFilter}>All harnesses</option>
                      ${harnessIds.map(
                        (id) =>
                          html`<option value=${id} .selected=${id === harnessFilter}>
                            ${id}
                          </option>`,
                      )}
                    </select>
                  </label>`
                : nothing}
              ${options.onGroupByChange
                ? html`<div class="eval-group-toggle" role="group" aria-label="Package grouping">
                    <button
                      type="button"
                      class="chip ${grouped ? 'active' : ''}"
                      data-testid="eval-package-group-harness-model"
                      aria-pressed=${String(grouped)}
                      @click=${() => options.onGroupByChange?.(true)}
                    >
                      Group by Harness × Model
                    </button>
                    <button
                      type="button"
                      class="chip ${!grouped ? 'active' : ''}"
                      data-testid="eval-package-group-flat"
                      aria-pressed=${String(!grouped)}
                      @click=${() => options.onGroupByChange?.(false)}
                    >
                      Flat
                    </button>
                  </div>`
                : nothing}
            </div>`
          : nothing}
      </div>
      <div class="package-table">
        <div class="package-row package-head">
          <span>Package</span><span>Harness × Model / Template</span><span>Status</span
          ><span>Diff</span><span>Evidence</span><span>Time / cost</span><span>Run</span>
        </div>
        ${groups
          ? groups.map(
              (group) => html`
                <div class="package-group-head" data-testid="eval-package-group">
                  <span class="harness-model-cell">
                    <span class="harness-badge ${group.inferred ? 'inferred' : ''}"
                      >${group.harnessId}${group.extensionVersion
                        ? ` v${group.extensionVersion}`
                        : ''}</span
                    >
                    ${group.harnessId === 'reference'
                      ? nothing
                      : html`<span class="harness-sep">×</span><strong>${group.model}</strong>`}
                  </span>
                  <small>${group.rows.length} package${group.rows.length === 1 ? '' : 's'}</small>
                </div>
                ${group.rows.map((row) => renderPackageRow(row))}
              `,
            )
          : filteredRows.map((row) => renderPackageRow(row))}
      </div>
    </section>
  `;
}
