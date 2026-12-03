import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  Methods,
  type ProjectIntegrationCapabilityStatus,
  type ProjectIntegrationCheck,
  type ProjectIntegrationLevel,
  type ProjectIntegrationMaturity,
  type ProjectIntegrationMaturityResult,
} from '@farmslot/protocol';
import { resourceQuery, type ResourceQueryStatus } from '@farmslot/protocol/client-cache';

import { gateway } from '../../gateway-client.js';
import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';
import { navigateHash } from '../../utils/url-state.js';
import {
  capCopilotPrompt,
  dispatchCopilotPromptRequest,
  sanitizeCopilotPromptText,
} from '../chat/copilot-handoff-prompts.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

export type CapabilityTone = 'ok' | 'warn' | 'fail' | 'muted';

export function capabilityStatusTone(status: ProjectIntegrationCapabilityStatus): CapabilityTone {
  switch (status) {
    case 'ready':
      return 'ok';
    case 'partial':
      return 'warn';
    case 'missing':
      return 'fail';
    case 'unknown':
      return 'muted';
  }
}

export function capabilityStatusGlyph(status: ProjectIntegrationCapabilityStatus): string {
  switch (status) {
    case 'ready':
      return '✓';
    case 'partial':
      return '◐';
    case 'missing':
      return '✗';
    case 'unknown':
      return '·';
  }
}

export function levelBadgeTone(level: ProjectIntegrationLevel): CapabilityTone {
  if (level >= 4) return 'ok';
  if (level >= 2) return 'warn';
  return 'fail';
}

export function formatCapabilityTooltip(check: ProjectIntegrationCheck): string {
  const parts: string[] = [`${check.label} (L${check.targetLevel}): ${check.summary}`];
  if (check.present.length > 0) parts.push(`Present: ${check.present.join(', ')}`);
  if (check.missing.length > 0) parts.push(`Missing: ${check.missing.join(', ')}`);
  if (check.detail) parts.push(check.detail);
  return parts.join('\n');
}

export function hasLevelUpOpportunities(farm: ProjectIntegrationMaturity): boolean {
  if (farm.packError) return true;
  if (farm.level < 5) return true;
  return farm.checks.some((check) => check.status === 'missing' || check.status === 'partial');
}

/** Build an unsent Co-Pilot handoff draft referencing `project-adopt` and exact gaps for one farm. */
export function buildFarmMaturityCopilotPrompt(farm: ProjectIntegrationMaturity): string {
  const gaps = farm.checks
    .filter((check) => check.status === 'missing' || check.status === 'partial')
    .map((check) => {
      const missingText = check.missing.length > 0 ? check.missing.join(', ') : check.summary;
      return `${check.label} (${check.status}): ${missingText}`;
    });

  const lines = [
    `Use the project-adopt workflow to help level up farm "${farm.project}" from ${farm.levelLabel} (currently ${farm.boundSlots} bound slot(s), ${farm.enabledSlots} enabled).`,
    farm.packError ? `Pack error: ${farm.packError}` : '',
    gaps.length > 0 ? `Capability gaps:\n${gaps.map((gap) => `- ${gap}`).join('\n')}` : '',
    farm.nextSteps.length > 0
      ? `Suggested next steps:\n${farm.nextSteps.map((step) => `- ${step}`).join('\n')}`
      : '',
    'Inspect projects/' +
      farm.project +
      '/project.json and its templates first, then propose a minimal plan to close these gaps before editing files.',
  ].filter(Boolean);

  return capCopilotPrompt(sanitizeCopilotPromptText(lines.join('\n')));
}

@customElement('farm-integration-maturity')
export class FarmIntegrationMaturity extends LitElement {
  static styles = css`
    :host {
      display: block;
      font-family: ${unsafeCSS(fonts.mono)};
      color: ${unsafeCSS(colors.textPrimary)};
    }

    .fm-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: ${unsafeCSS(spacing.md)};
      flex-wrap: wrap;
      margin-bottom: ${unsafeCSS(spacing.lg)};
    }

    .fm-title-group {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .fm-title {
      margin: 0;
      font-size: ${unsafeCSS(fonts.sizeLg)};
      color: ${unsafeCSS(colors.textPrimary)};
    }

    .fm-subtitle {
      font-size: ${unsafeCSS(fonts.sizeXs)};
      color: ${unsafeCSS(colors.textMuted)};
    }

    .fm-header-actions {
      display: flex;
      align-items: center;
      gap: ${unsafeCSS(spacing.sm)};
      flex-wrap: wrap;
    }

    .fm-summary-pill {
      font-size: ${unsafeCSS(fonts.sizeXs)};
      padding: 2px 7px;
      border-radius: 10px;
      border: 1px solid ${unsafeCSS(colors.bgCard)};
      background: ${unsafeCSS(colors.bgSurface)};
      color: ${unsafeCSS(colors.textSecondary)};
    }

    .fm-btn {
      padding: 4px 10px;
      border-radius: ${unsafeCSS(radii.sm)};
      border: 1px solid ${unsafeCSS(colors.accent)};
      background: transparent;
      color: ${unsafeCSS(colors.accent)};
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      cursor: pointer;
      transition: background 0.15s;
    }

    .fm-btn:hover {
      background: ${unsafeCSS(colors.accent)}22;
    }

    .fm-btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    .fm-btn.secondary {
      border-color: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textSecondary)};
    }

    .fm-btn.secondary:hover {
      background: ${unsafeCSS(colors.bgCard)};
    }

    .fm-list {
      display: flex;
      flex-direction: column;
      gap: ${unsafeCSS(spacing.md)};
    }

    .fm-card {
      border: 1px solid ${unsafeCSS(colors.bgCard)};
      border-radius: ${unsafeCSS(radii.md)};
      background: ${unsafeCSS(colors.bgSurface)};
      padding: ${unsafeCSS(spacing.md)};
    }

    .fm-card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: ${unsafeCSS(spacing.md)};
      flex-wrap: wrap;
      margin-bottom: ${unsafeCSS(spacing.sm)};
    }

    .fm-card-identity {
      display: flex;
      align-items: center;
      gap: ${unsafeCSS(spacing.sm)};
      flex-wrap: wrap;
    }

    .fm-project-name {
      font-size: ${unsafeCSS(fonts.sizeMd)};
      font-weight: 700;
      color: ${unsafeCSS(colors.textPrimary)};
      background: transparent;
      border: none;
      padding: 0;
      font-family: ${unsafeCSS(fonts.mono)};
      cursor: pointer;
      text-align: left;
    }

    .fm-project-name:hover {
      color: ${unsafeCSS(colors.accent)};
      text-decoration: underline;
    }

    .fm-project-name.static {
      cursor: default;
    }

    .fm-project-name.static:hover {
      color: ${unsafeCSS(colors.textPrimary)};
      text-decoration: none;
    }

    .fm-level-badge {
      font-size: ${unsafeCSS(fonts.sizeXs)};
      font-weight: 700;
      padding: 2px 8px;
      border-radius: 10px;
      border: 1px solid transparent;
    }

    .fm-level-badge.ok {
      color: ${unsafeCSS(colors.statusOk)};
      background: ${unsafeCSS(colors.statusOk)}1a;
      border-color: ${unsafeCSS(colors.statusOk)}55;
    }

    .fm-level-badge.warn {
      color: ${unsafeCSS(colors.statusWarn)};
      background: ${unsafeCSS(colors.statusWarn)}1a;
      border-color: ${unsafeCSS(colors.statusWarn)}55;
    }

    .fm-level-badge.fail {
      color: ${unsafeCSS(colors.statusFail)};
      background: ${unsafeCSS(colors.statusFail)}1a;
      border-color: ${unsafeCSS(colors.statusFail)}55;
    }

    .fm-slots-meta {
      font-size: ${unsafeCSS(fonts.sizeXs)};
      color: ${unsafeCSS(colors.textMuted)};
    }

    .fm-card-actions {
      display: flex;
      align-items: center;
      gap: ${unsafeCSS(spacing.sm)};
    }

    .fm-pills {
      display: flex;
      flex-wrap: wrap;
      gap: ${unsafeCSS(spacing.sm)};
      margin: ${unsafeCSS(spacing.sm)} 0;
    }

    .fm-pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      padding: 3px 8px;
      border-radius: ${unsafeCSS(radii.sm)};
      border: 1px solid transparent;
      cursor: pointer;
      background: ${unsafeCSS(colors.bgInput)};
    }

    .fm-pill.ok {
      color: ${unsafeCSS(colors.statusOk)};
      border-color: ${unsafeCSS(colors.statusOk)}44;
      background: ${unsafeCSS(colors.statusOk)}12;
    }

    .fm-pill.warn {
      color: ${unsafeCSS(colors.statusWarn)};
      border-color: ${unsafeCSS(colors.statusWarn)}55;
      background: ${unsafeCSS(colors.statusWarn)}14;
    }

    .fm-pill.fail {
      color: ${unsafeCSS(colors.statusFail)};
      border-color: ${unsafeCSS(colors.statusFail)}55;
      background: ${unsafeCSS(colors.statusFail)}14;
    }

    .fm-pill.muted {
      color: ${unsafeCSS(colors.textMuted)};
      border-color: ${unsafeCSS(colors.bgCard)};
      background: ${unsafeCSS(colors.bgInput)};
    }

    .fm-pack-error {
      margin: ${unsafeCSS(spacing.sm)} 0;
      padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
      border-radius: ${unsafeCSS(radii.sm)};
      border: 1px solid ${unsafeCSS(colors.statusFail)}66;
      background: ${unsafeCSS(colors.statusFail)}14;
      color: ${unsafeCSS(colors.statusFail)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
    }

    .fm-next-steps {
      margin-top: ${unsafeCSS(spacing.sm)};
      padding-top: ${unsafeCSS(spacing.sm)};
      border-top: 1px solid ${unsafeCSS(colors.bgCard)};
    }

    .fm-next-title {
      font-size: ${unsafeCSS(fonts.sizeXs)};
      color: ${unsafeCSS(colors.textMuted)};
      text-transform: uppercase;
      letter-spacing: 0.05em;
      margin-bottom: 4px;
    }

    .fm-next-list {
      margin: 0;
      padding-left: 16px;
      color: ${unsafeCSS(colors.textSecondary)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      line-height: 1.5;
    }

    .fm-all-ready {
      font-size: ${unsafeCSS(fonts.sizeXs)};
      color: ${unsafeCSS(colors.statusOk)};
    }

    .fm-details {
      margin-top: ${unsafeCSS(spacing.sm)};
      padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
      border-radius: ${unsafeCSS(radii.sm)};
      border: 1px solid ${unsafeCSS(colors.bgCard)};
      background: ${unsafeCSS(colors.bgInput)};
      display: flex;
      flex-direction: column;
      gap: ${unsafeCSS(spacing.sm)};
    }

    .fm-detail-row {
      display: flex;
      flex-direction: column;
      gap: 2px;
      font-size: ${unsafeCSS(fonts.sizeXs)};
      padding-bottom: ${unsafeCSS(spacing.xs)};
      border-bottom: 1px solid ${unsafeCSS(colors.bgCard)}66;
    }

    .fm-detail-row:last-child {
      border-bottom: none;
      padding-bottom: 0;
    }

    .fm-detail-head {
      display: flex;
      align-items: center;
      gap: ${unsafeCSS(spacing.sm)};
      color: ${unsafeCSS(colors.textPrimary)};
      font-weight: 600;
    }

    .fm-detail-summary {
      color: ${unsafeCSS(colors.textSecondary)};
    }

    .fm-detail-missing {
      color: ${unsafeCSS(colors.statusFail)};
    }

    .fm-detail-present {
      color: ${unsafeCSS(colors.textMuted)};
    }

    .fm-empty,
    .fm-error {
      padding: ${unsafeCSS(spacing.xl)};
      text-align: center;
      font-size: ${unsafeCSS(fonts.sizeSm)};
      color: ${unsafeCSS(colors.textMuted)};
    }

    .fm-error {
      color: ${unsafeCSS(colors.statusFail)};
    }
  `;

  /** Optional single-project scope; omit to render all registered farms. */
  @property() project = '';

  /** Optional global project filter applied when showing the multi-farm overview. */
  @property({ attribute: false }) filterProjects: readonly string[] = [];

  @state() private _result: ProjectIntegrationMaturityResult | null = null;
  @state() private _status: ResourceQueryStatus = 'loading';
  @state() private _observedAt: number | undefined = undefined;
  @state() private _loading = false;
  @state() private _error = '';
  @state() private _expandedProjects = new Set<string>();

  private readonly _query = new ResourceQueryController<ProjectIntegrationMaturityResult>(
    this,
    (state) => {
      this._result = this._query.belongsToWorkspace ? (state.data ?? null) : null;
      this._status = state.status;
      this._observedAt = state.observedAt;
      this._loading = state.status === 'loading';
      this._error = state.error?.message ?? '';
    },
  );

  override connectedCallback() {
    super.connectedCallback();
    this._syncQuery();
  }

  override willUpdate(changed: Map<string, unknown>) {
    if (changed.has('project')) this._syncQuery();
  }

  private _syncQuery() {
    const trimmed = this.project.trim();
    this._query.setQuery(
      resourceQuery<ProjectIntegrationMaturityResult>(
        Methods.PROJECT_INTEGRATION_STATUS,
        trimmed ? { project: trimmed } : undefined,
      ),
    );
  }

  private _visibleProjects(): ProjectIntegrationMaturity[] {
    const projects = this._result?.projects ?? [];
    if (this.project.trim() || this.filterProjects.length === 0) return projects;
    return projects.filter((item) => this.filterProjects.includes(item.project));
  }

  private _toggleDetails(projectName: string) {
    const next = new Set(this._expandedProjects);
    if (next.has(projectName)) next.delete(projectName);
    else next.add(projectName);
    this._expandedProjects = next;
  }

  private _levelUpWithCopilot(farm: ProjectIntegrationMaturity) {
    const prompt = buildFarmMaturityCopilotPrompt(farm);
    dispatchCopilotPromptRequest(this, {
      prompt,
      submit: false,
      sourceSurface: 'config-maturity',
    });
  }

  private _renderCapabilityDetails(farm: ProjectIntegrationMaturity) {
    return html`
      <div class="fm-details" data-testid="farm-maturity-details">
        ${farm.checks.map((check) => {
          const tone = capabilityStatusTone(check.status);
          return html`
            <div class="fm-detail-row">
              <div class="fm-detail-head">
                <span class="fm-pill ${tone}" style="cursor:default; padding: 1px 6px;">
                  ${capabilityStatusGlyph(check.status)} ${check.status}
                </span>
                <span>${check.label}</span>
                <span style="color:${colors.textMuted}; font-weight:400;"
                  >${check.optional ? 'Optional' : `L${check.targetLevel}`}</span
                >
              </div>
              <div class="fm-detail-summary">${check.summary}</div>
              ${check.missing.length > 0
                ? html`<div class="fm-detail-missing">Missing: ${check.missing.join(', ')}</div>`
                : nothing}
              ${check.present.length > 0
                ? html`<div class="fm-detail-present">Present: ${check.present.join(', ')}</div>`
                : nothing}
              ${check.detail ? html`<div class="fm-detail-present">${check.detail}</div>` : nothing}
            </div>
          `;
        })}
      </div>
    `;
  }

  private _renderFarmCard(farm: ProjectIntegrationMaturity) {
    const expanded = this._expandedProjects.has(farm.project);
    const canCopilot = gateway.workspaceAccess === 'farm' && hasLevelUpOpportunities(farm);
    const singleMode = Boolean(this.project.trim());
    const slotText =
      farm.boundSlots === 0
        ? '0 slots'
        : farm.enabledSlots < farm.boundSlots
          ? `${farm.enabledSlots}/${farm.boundSlots} slots enabled`
          : `${farm.boundSlots} slot${farm.boundSlots === 1 ? '' : 's'}`;

    return html`
      <div class="fm-card" data-testid="farm-maturity-card" data-project=${farm.project}>
        <div class="fm-card-head">
          <div class="fm-card-identity">
            ${singleMode
              ? html`<span class="fm-project-name static">${farm.project}</span>`
              : html`<button
                  class="fm-project-name"
                  @click=${() => {
                    const handled = this.dispatchEvent(
                      new CustomEvent<{ project: string }>('farm-maturity-select-project', {
                        detail: { project: farm.project },
                        bubbles: true,
                        composed: true,
                        cancelable: true,
                      }),
                    );
                    if (handled) navigateHash(`#config/project/${farm.project}`);
                  }}
                >
                  ${farm.project}
                </button>`}
            <span
              class="fm-level-badge ${levelBadgeTone(farm.level)}"
              data-testid="farm-level-badge"
            >
              ${farm.levelLabel}
            </span>
            <span class="fm-slots-meta">${slotText}</span>
          </div>
          <div class="fm-card-actions">
            <button
              class="fm-btn secondary"
              data-testid="farm-maturity-toggle-details"
              @click=${() => this._toggleDetails(farm.project)}
            >
              ${expanded ? 'Hide details' : 'Details'}
            </button>
            ${canCopilot
              ? html`<button
                  class="fm-btn"
                  data-testid="farm-maturity-level-up"
                  @click=${() => this._levelUpWithCopilot(farm)}
                >
                  Level up with Co-Pilot
                </button>`
              : nothing}
          </div>
        </div>

        ${farm.packError
          ? html`<div class="fm-pack-error">Pack error: ${farm.packError}</div>`
          : nothing}

        <div class="fm-pills">
          ${farm.checks.map((check) => {
            const tone = capabilityStatusTone(check.status);
            return html`
              <button
                class="fm-pill ${tone}"
                data-testid="farm-capability-pill"
                data-capability=${check.id}
                data-status=${check.status}
                title=${formatCapabilityTooltip(check)}
                @click=${() => this._toggleDetails(farm.project)}
              >
                <span>${capabilityStatusGlyph(check.status)}</span>
                <span>${check.shortLabel}</span>
              </button>
            `;
          })}
        </div>

        ${expanded ? this._renderCapabilityDetails(farm) : nothing}

        <div class="fm-next-steps">
          <div class="fm-next-title">Next steps</div>
          ${farm.nextSteps.length > 0
            ? html`<ul class="fm-next-list">
                ${farm.nextSteps.map((step) => html`<li>${step}</li>`)}
              </ul>`
            : html`<div class="fm-all-ready">All L1–L5 integration checks ready.</div>`}
        </div>
      </div>
    `;
  }

  override render() {
    const farms = this._visibleProjects();
    const visibleByLevel = { L1: 0, L2: 0, L3: 0, L4: 0, L5: 0 };
    for (const farm of farms) {
      visibleByLevel[`L${farm.level}`]++;
    }

    return html`
      <div class="fm-header">
        <div class="fm-title-group">
          <h3 class="fm-title">
            ${this.project.trim()
              ? `${this.project.trim()} · Integration Maturity`
              : 'Farm Integration Maturity'}
          </h3>
          <div class="fm-subtitle">
            Live L1–L5 readiness across hooks, recipes, execution templates, debrief retros,
            Learnings v1, and repo docs/skills.
          </div>
        </div>
        <div class="fm-header-actions">
          ${farms.length > 0 && !this.project.trim()
            ? (['L5', 'L4', 'L3', 'L2', 'L1'] as const)
                .filter((key) => visibleByLevel[key] > 0)
                .map(
                  (key) =>
                    html`<span class="fm-summary-pill">${key}: ${visibleByLevel[key]}</span>`,
                )
            : nothing}
          <button
            class="fm-btn secondary"
            ?disabled=${this._loading}
            @click=${() => void this._query.retry()}
          >
            ${this._loading ? 'Refreshing...' : 'Refresh'}
          </button>
        </div>
      </div>

      ${this._status === 'stale' && this._result
        ? html`<div
            class="fm-pack-error"
            data-testid="farm-maturity-stale"
            style="border-color:${colors.statusWarn}66;background:${colors.statusWarn}14;color:${colors.statusWarn};"
          >
            Saved maturity
            snapshot${this._observedAt
              ? ` (observed ${new Date(this._observedAt).toLocaleTimeString()})`
              : ''}
            — refresh or reconnect for live inspection.
          </div>`
        : nothing}
      ${this._error
        ? html`<div class="fm-error" role="alert">${this._error}</div>`
        : this._loading && !this._result
          ? html`<div class="fm-empty">Inspecting farm integration maturity...</div>`
          : farms.length === 0
            ? html`<div class="fm-empty">No registered farms match the current filter.</div>`
            : html`<div class="fm-list">${farms.map((farm) => this._renderFarmCard(farm))}</div>`}
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'farm-integration-maturity': FarmIntegrationMaturity;
  }
}
