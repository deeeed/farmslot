import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  Methods,
  type ProjectIntegrationCapabilityStatus,
  type ProjectIntegrationLevel,
  type ProjectIntegrationMaturity,
  type ProjectIntegrationMaturityResult,
} from '@farmslot/protocol';
import { resourceQuery, type ResourceQueryStatus } from '@farmslot/protocol/client-cache';

import { gateway } from '../../gateway-client.js';
import { colors } from '../../styles/theme-tokens.js';
import { navigateHash } from '../../utils/url-state.js';
import {
  capCopilotPrompt,
  dispatchCopilotPromptRequest,
  sanitizeCopilotPromptText,
} from '../chat/copilot-handoff-prompts.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import { configText } from './config-contrast.js';
import {
  CAPABILITY_GUIDE,
  type CapabilityGuideEntry,
  formatCapabilityTooltip,
  formatLevelTooltip,
  getCapabilityGuide,
  getLevelGuide,
  MATURITY_LEVEL_GUIDE,
  MATURITY_LEVEL_UP_STEPS,
  type MaturityLevelGuideEntry,
  type MaturityTutorialStep,
  renderFarmMaturityGuide,
} from './farm-integration-maturity-guide.js';
import { farmIntegrationMaturityStyles } from './farm-integration-maturity-styles.js';

export {
  CAPABILITY_GUIDE,
  type CapabilityGuideEntry,
  formatCapabilityTooltip,
  formatLevelTooltip,
  getCapabilityGuide,
  getLevelGuide,
  MATURITY_LEVEL_GUIDE,
  MATURITY_LEVEL_UP_STEPS,
  type MaturityLevelGuideEntry,
  type MaturityTutorialStep,
};

export type CapabilityTone = 'ok' | 'warn' | 'fail' | 'muted';

const SUMMARY_LEVELS: readonly ProjectIntegrationLevel[] = [5, 4, 3, 2, 1];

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
  static styles = farmIntegrationMaturityStyles;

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
  @state() private _showGuide = false;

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

  private _toggleGuide() {
    this._showGuide = !this._showGuide;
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
          const guide = getCapabilityGuide(check.id);
          const isGap = check.status === 'partial' || check.status === 'missing';
          return html`
            <div class="fm-detail-row">
              <div class="fm-detail-head">
                <span class="fm-pill ${tone}" style="cursor:default; padding: 1px 6px;">
                  ${capabilityStatusGlyph(check.status)} ${check.status}
                </span>
                <span>${check.label}</span>
                <span style="color:${configText.muted}; font-weight:400;"
                  >${check.optional ? 'Optional' : `L${check.targetLevel}`}</span
                >
              </div>
              <div class="fm-detail-summary">${check.summary}</div>
              ${guide
                ? html`<div
                    class="fm-detail-why ${isGap ? 'gap' : ''}"
                    data-testid="farm-detail-why"
                  >
                    <span class="fm-detail-why-label">Why it matters:</span>
                    ${guide.whatItProvides} ${guide.whyItHelps}
                  </div>`
                : nothing}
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
              title=${formatLevelTooltip(farm.level)}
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
            ? SUMMARY_LEVELS.filter((level) => visibleByLevel[`L${level}`] > 0).map((level) => {
                const key = `L${level}` as const;
                return html`<span
                  class="fm-summary-pill"
                  data-testid="farm-summary-level-pill"
                  title=${formatLevelTooltip(level)}
                  >${key}: ${visibleByLevel[key]}</span
                >`;
              })
            : nothing}
          <button
            class="fm-btn secondary"
            data-testid="farm-maturity-toggle-guide"
            aria-expanded=${this._showGuide ? 'true' : 'false'}
            @click=${() => this._toggleGuide()}
          >
            ${this._showGuide ? 'Hide guide' : '? How L1–L5 works'}
          </button>
          <button
            class="fm-btn secondary"
            ?disabled=${this._loading}
            @click=${() => void this._query.retry()}
          >
            ${this._loading ? 'Refreshing...' : 'Refresh'}
          </button>
        </div>
      </div>

      ${this._showGuide ? renderFarmMaturityGuide(levelBadgeTone) : nothing}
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
