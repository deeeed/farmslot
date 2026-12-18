import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type { SlotStatus } from '@farmslot/protocol';

import { type AppState, getState, subscribe, updateGlobalFilters } from '../../state.js';
import { colors, fonts, spacing } from '../../styles/theme-tokens.js';

import { planningChoiceStyles, renderToggleChips } from './planning-controls.js';

@customElement('global-filter-bar')
export class GlobalFilterBar extends LitElement {
  @property({ attribute: false }) slots: SlotStatus[] = [];

  @state() private selectedProjects: string[] = [];
  @state() private selectedMachines: string[] = [];
  /** The full Projects/Machines picker row; collapsed by default to a `Filters` trigger. */
  @state() private expanded = false;

  private _unsub?: () => void;

  static styles = [
    planningChoiceStyles,
    css`
      :host {
        display: block;
      }
      .filter-bar {
        display: flex;
        align-items: center;
        gap: ${unsafeCSS(spacing.md)};
        padding: 6px ${unsafeCSS(spacing.xl)};
        font-family: ${unsafeCSS(fonts.mono)};
        font-size: 11px;
        color: ${unsafeCSS(colors.textSecondary)};
        background: ${unsafeCSS(colors.bgSurface)};
        border-bottom: 1px solid ${unsafeCSS(colors.bgCard)};
        flex-shrink: 0;
        flex-wrap: wrap;
        align-content: flex-start;
        box-sizing: border-box;
      }
      .label {
        color: ${unsafeCSS(colors.textSecondary)};
        white-space: nowrap;
      }
      .sep {
        color: ${unsafeCSS(colors.textMuted)};
        margin: 0 2px;
      }
      .filter-bar.collapsed {
        justify-content: flex-end;
        padding-top: 3px;
        padding-bottom: 3px;
      }
      .spacer {
        flex: 1;
      }
      .active-chip {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 1px 4px 1px 8px;
        border-radius: 999px;
        border: 1px solid ${unsafeCSS(colors.accent)};
        color: ${unsafeCSS(colors.textPrimary)};
        background: ${unsafeCSS(colors.accent)}22;
        white-space: nowrap;
      }
      .active-chip button {
        background: transparent;
        border: none;
        color: inherit;
        cursor: pointer;
        font: inherit;
        padding: 0 4px;
      }
      .filters-toggle {
        background: transparent;
        border: 1px solid ${unsafeCSS(colors.bgCardHover)};
        border-radius: 6px;
        color: ${unsafeCSS(colors.textSecondary)};
        cursor: pointer;
        font: inherit;
        padding: 2px 8px;
      }
      .filters-toggle[aria-expanded='true'],
      .filters-toggle:hover {
        color: ${unsafeCSS(colors.textPrimary)};
        background: ${unsafeCSS(colors.bgCard)};
      }
      .picker {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: ${unsafeCSS(spacing.md)};
        width: 100%;
      }
      .clear-btn {
        background: transparent;
        border: none;
        color: ${unsafeCSS(colors.textSecondary)};
        cursor: pointer;
        font-family: inherit;
        font-size: 10px;
        padding: 2px 4px;
        text-decoration: underline;
      }
      .clear-btn:hover {
        color: ${unsafeCSS(colors.textPrimary)};
      }
    `,
  ];

  connectedCallback() {
    super.connectedCallback();
    this._syncFromState(getState());
    this._unsub = subscribe((s) => this._syncFromState(s));
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this._unsub?.();
  }

  private _syncFromState(s: AppState) {
    this.selectedProjects = s.globalFilters.projects;
    this.selectedMachines = s.globalFilters.machines;
  }

  private _commit(): void {
    updateGlobalFilters({
      projects: this.selectedProjects,
      machines: this.selectedMachines,
    });
  }

  // Derive available projects: if machines selected, only show projects on those machines
  private get availableProjects(): string[] {
    const source =
      this.selectedMachines.length > 0
        ? this.slots.filter((s) => this.selectedMachines.includes(s.machine))
        : this.slots;
    return [...new Set(source.map((s) => s.project))].sort();
  }

  // Derive available machines: if projects selected, only show machines that have those projects
  private get availableMachines(): string[] {
    const source =
      this.selectedProjects.length > 0
        ? this.slots.filter((s) => this.selectedProjects.includes(s.project))
        : this.slots;
    return [...new Set(source.map((s) => s.machine))].sort();
  }

  private _toggleProject(project: string) {
    this.selectedProjects = this.selectedProjects.includes(project)
      ? this.selectedProjects.filter((p) => p !== project)
      : [...this.selectedProjects, project];
    this._commit();
  }

  private _toggleMachine(machine: string) {
    this.selectedMachines = this.selectedMachines.includes(machine)
      ? this.selectedMachines.filter((m) => m !== machine)
      : [...this.selectedMachines, machine];
    this._commit();
  }

  private _clearAll() {
    this.selectedProjects = [];
    this.selectedMachines = [];
    this._commit();
  }

  private get hasFilters(): boolean {
    return this.selectedProjects.length > 0 || this.selectedMachines.length > 0;
  }

  private renderActiveChips() {
    const chip = (kind: 'project' | 'machine', value: string) =>
      html`<span class="active-chip" data-testid="global-filter-active-chip">
        ${value}
        <button
          type="button"
          aria-label=${`Remove ${kind} filter ${value}`}
          @click=${() =>
            kind === 'project' ? this._toggleProject(value) : this._toggleMachine(value)}
        >
          ×
        </button>
      </span>`;
    return html`${this.selectedProjects.map((p) => chip('project', p))}
    ${this.selectedMachines.map((m) => chip('machine', m))}`;
  }

  private renderPicker(projects: string[], machines: string[]) {
    const showProjects = projects.length > 1 || this.selectedProjects.length > 0;
    const showMachines = machines.length > 1 || this.selectedMachines.length > 0;
    return html`<div class="picker" data-testid="global-filter-picker">
      ${showProjects
        ? html`
            <span class="label">Projects:</span>
            ${renderToggleChips({
              options: projects,
              selected: this.selectedProjects,
              onToggle: (project) => this._toggleProject(project),
              testId: 'global-filter-projects',
            })}
          `
        : nothing}
      ${showProjects && showMachines ? html`<span class="sep">|</span>` : nothing}
      ${showMachines
        ? html`
            <span class="label">Machines:</span>
            ${renderToggleChips({
              options: machines,
              selected: this.selectedMachines,
              onToggle: (machine) => this._toggleMachine(machine),
              testId: 'global-filter-machines',
            })}
          `
        : nothing}
    </div>`;
  }

  render() {
    const projects = this.availableProjects;
    const machines = this.availableMachines;
    const hasChoices = projects.length > 1 || machines.length > 1;
    if (!hasChoices && !this.hasFilters) return nothing;

    return html`
      <div
        class="filter-bar ${this.hasFilters || this.expanded ? '' : 'collapsed'}"
        data-filter-state=${this.hasFilters ? 'active' : this.expanded ? 'open' : 'collapsed'}
      >
        ${this.hasFilters ? this.renderActiveChips() : nothing}
        <span class="spacer"></span>
        ${this.hasFilters
          ? html`<button
              class="clear-btn"
              data-testid="global-filter-clear"
              @click=${this._clearAll}
            >
              Clear
            </button>`
          : nothing}
        <button
          type="button"
          class="filters-toggle"
          data-testid="global-filter-toggle"
          aria-expanded=${this.expanded ? 'true' : 'false'}
          title="Filter by project or machine"
          @click=${() => {
            this.expanded = !this.expanded;
          }}
        >
          Filters${this.hasFilters
            ? ` (${this.selectedProjects.length + this.selectedMachines.length})`
            : ''}
        </button>
        ${this.expanded ? this.renderPicker(projects, machines) : nothing}
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'global-filter-bar': GlobalFilterBar;
  }
}
