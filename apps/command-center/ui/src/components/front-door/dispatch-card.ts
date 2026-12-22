import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  type ConfigProjectsResult,
  Methods,
  type RunCreateResult,
  type SessionTransportSettings,
} from '@farmslot/protocol';
import { ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import '../shared/review-dispatch-picker.js';
import '../shared/sleek-select.js';

import { gateway } from '../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../resource-cache.js';
import { getState, projectsQuery, subscribe } from '../../state.js';
import { colors, radii } from '../../styles/theme-tokens.js';
import {
  effectiveSessionTransport,
  SESSION_TRANSPORT_QUERY,
} from '../../utils/ui-preferences-storage.js';
import {
  buildMachineOptions,
  buildProjectOptions,
} from '../chat/native-interactive-card/native-interactive-card-dispatch-fleet.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';
import type { SleekPickerOption } from '../shared/sleek-picker-model.js';
import type { SleekSelectChangeDetail } from '../shared/sleek-select.js';

import { type Lane, type LaneChoices, planLanes, type TicketRef } from './command-bar-model.js';
import { frontDoorStyles } from './front-door-styles.js';

type Outcome = { run: string } | { error: string };

const LIMIT_OPTIONS: SleekPickerOption[] = [
  { value: 'parallel', label: 'One lane per ticket', subtitle: 'All at once, slots permitting' },
  { value: 'two', label: 'Two lanes', subtitle: 'The rest wait for a slot' },
  { value: 'sequential', label: 'One lane', subtitle: 'One ticket after another' },
];
const JIRA_FLOW_OPTIONS: SleekPickerOption[] = [
  { value: 'fix-bug', label: 'Fix bug' },
  { value: 'dev', label: 'Dev' },
];
const PR_FLOW_OPTIONS: SleekPickerOption[] = [
  { value: 'review-pr', label: 'Review PR' },
  { value: 'pr-complete', label: 'Complete PR' },
];

/** One run per ticket, from the tickets and pull requests pasted in the Command Bar. */
@customElement('dispatch-card')
export class DispatchCard extends LitElement {
  @property({ attribute: false }) refs: readonly TicketRef[] = [];
  @state() private choices: LaneChoices = {
    project: '',
    machine: '',
    limit: 'parallel',
    jiraFlow: 'fix-bug',
    prFlow: 'review-pr',
  };
  @state() private busy = false;
  @state() private outcomes: ReadonlyMap<string, Outcome> = new Map();
  private stopState?: () => void;
  private readonly picker = new ReviewDispatchViewModel({ context: { allowedActions: ['chat'] } });
  private readonly projects = new ResourceQueryController<ConfigProjectsResult>(this);
  private readonly transport = new ResourceQueryController<SessionTransportSettings>(
    this,
    undefined,
    () => gateway.isGlobalAdmin,
  );

  static styles = [
    frontDoorStyles,
    css`
      :host {
        display: grid;
        gap: 10px;
        padding: 12px;
        border: 1px solid ${unsafeCSS(colors.accent)};
        border-radius: ${unsafeCSS(radii.lg)};
        background: ${unsafeCSS(colors.bgSurface)};
      }
      header {
        display: flex;
        flex-wrap: wrap;
        align-items: baseline;
        gap: 8px;
      }
      ul {
        display: grid;
        gap: 4px;
        margin: 0;
        padding: 0;
        list-style: none;
      }
      li {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 4px 8px;
        padding: 4px 8px;
        border: 1px solid ${unsafeCSS(colors.bgCardHover)};
        border-radius: ${unsafeCSS(radii.md)};
        background: ${unsafeCSS(colors.bgCard)};
      }
      li .grow {
        flex: 1;
        min-width: 0;
        overflow-wrap: anywhere;
      }
      .fields {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
        gap: 8px;
      }
      .field {
        display: grid;
        gap: 3px;
        min-width: 0;
      }
      footer {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px;
      }
    `,
  ];

  override connectedCallback(): void {
    super.connectedCallback();
    this.projects.setQuery(projectsQuery);
    this.transport.setQuery(SESSION_TRANSPORT_QUERY);
    this.stopState = subscribe(() => this.requestUpdate());
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.stopState?.();
  }

  /** Tickets that have not started yet. */
  private get waiting(): TicketRef[] {
    return this.refs.filter((ref) => {
      const outcome = this.outcomes.get(ref.id);
      return !outcome || 'error' in outcome;
    });
  }

  private lanes(): Lane[] {
    const { runner, model, effort } = this.picker.toSelection();
    return planLanes(
      this.waiting,
      {
        ...this.choices,
        runner,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
      },
      this.projects.state.data?.projects ?? [],
      getState().fleet?.slots ?? [],
    );
  }

  /** Whether every ticket shown can start. */
  get ready(): boolean {
    const lanes = this.lanes();
    return !this.busy && lanes.length > 0 && lanes.every((lane) => lane.params);
  }

  /** Starts the lanes in order. A refused one keeps its place and says why. */
  async dispatch(): Promise<void> {
    if (!this.ready) return;
    const lanes = this.lanes();
    const workspace = getResourceWorkspaceKey();
    const transport = effectiveSessionTransport(this.transport.state.data);
    this.busy = true;
    for (const { ref, params } of lanes) {
      if (!params || workspace !== getResourceWorkspaceKey()) break;
      let outcome: Outcome;
      try {
        const { run } = await gateway.request<RunCreateResult>(
          transport === 'native' ? Methods.RUN_CREATE_NATIVE : Methods.RUN_CREATE,
          { ...params, transport },
          { timeout: null },
        );
        outcome = { run: run.id };
      } catch (error) {
        outcome = { error: error instanceof Error ? error.message : String(error) };
      }
      this.outcomes = new Map([...this.outcomes, [ref.id, outcome]]);
    }
    this.busy = false;
    if (!this.waiting.length) this.dispatchEvent(new CustomEvent('dispatched'));
  }

  private choose(change: Partial<LaneChoices>): void {
    this.choices = { ...this.choices, ...change };
  }

  private renderSelect(
    label: string,
    value: string,
    options: SleekPickerOption[],
    pick: (value: string) => void,
  ) {
    return html`<div class="field">
      <span class="muted">${label}</span>
      <sleek-select
        block
        compact
        searchable
        mode="popover"
        aria-label=${label}
        heading=${label}
        data-testid=${`dispatch-card-${label.toLowerCase().replaceAll(' ', '-')}`}
        .options=${options}
        .value=${value}
        ?disabled=${this.busy}
        @sleek-select-change=${(event: CustomEvent<SleekSelectChangeDetail>) =>
          pick(event.detail.value)}
      ></sleek-select>
    </div>`;
  }

  private renderFields() {
    const { choices } = this;
    const { fleet } = getState();
    const names = this.projects.state.data?.projects.map((project) => project.name);
    const projects = buildProjectOptions(choices.project, fleet, names).map((option) =>
      option.value ? option : { ...option, label: 'From each ticket' },
    );
    const has = (kind: TicketRef['kind']) => this.refs.some((ref) => ref.kind === kind);
    return html`<div class="fields">
        ${this.renderSelect('Repo', choices.project, projects, (project) =>
          this.choose({ project }),
        )}
        ${this.renderSelect(
          'Node',
          choices.machine,
          buildMachineOptions(choices.machine, choices.project, fleet),
          (machine) => this.choose({ machine }),
        )}
        ${has('jira')
          ? this.renderSelect('Ticket flow', choices.jiraFlow, JIRA_FLOW_OPTIONS, (value) =>
              this.choose({ jiraFlow: value === 'dev' ? 'dev' : 'fix-bug' }),
            )
          : nothing}
        ${has('pr')
          ? this.renderSelect('PR flow', choices.prFlow, PR_FLOW_OPTIONS, (value) =>
              this.choose({ prFlow: value === 'pr-complete' ? 'pr-complete' : 'review-pr' }),
            )
          : nothing}
        ${this.refs.length > 1
          ? this.renderSelect('Slots', choices.limit, LIMIT_OPTIONS, (value) =>
              this.choose({
                limit: value === 'two' ? 'two' : value === 'sequential' ? 'sequential' : 'parallel',
              }),
            )
          : nothing}
      </div>
      <review-dispatch-picker
        .viewModel=${this.picker}
        .review=${false}
        ?disabled=${this.busy}
        compact
        @review-dispatch-change=${() => this.requestUpdate()}
      ></review-dispatch-picker>`;
  }

  private renderTicket(ref: TicketRef, lane: Lane | undefined) {
    const outcome = this.outcomes.get(ref.id);
    const started = outcome && 'run' in outcome ? outcome.run : undefined;
    const failed = outcome && 'error' in outcome ? outcome.error : undefined;
    return html`<li data-testid="dispatch-ticket" data-ticket=${ref.id}>
      <strong>${ref.id}</strong>
      <span class="grow muted">${lane?.project ?? ''}</span>
      ${started
        ? html`<a href=${`#run/${started}`}>Run started</a>`
        : html`<button
            type="button"
            class="btn quiet"
            aria-label=${`Remove ${ref.id}`}
            ?disabled=${this.busy}
            @click=${() => this.dispatchEvent(new CustomEvent('remove-ref', { detail: ref.id }))}
          >
            Remove
          </button>`}
      ${failed || lane?.problem
        ? html`<div class="error">${failed ?? lane?.problem}</div>`
        : nothing}
    </li>`;
  }

  override render() {
    const lanes = new Map(this.lanes().map((lane) => [lane.ref.id, lane]));
    const count = lanes.size;
    return html`<header>
        <strong>Multi-Ticket Dispatch</strong>
        <span class="muted">${this.refs.length} item${this.refs.length === 1 ? '' : 's'}</span>
      </header>
      <ul>
        ${this.refs.map((ref) => this.renderTicket(ref, lanes.get(ref.id)))}
      </ul>
      ${count ? this.renderFields() : nothing}
      <footer>
        ${count
          ? html`<button
              type="button"
              class="btn primary"
              data-testid="dispatch-card-submit"
              ?disabled=${!this.ready}
              @click=${() => void this.dispatch()}
            >
              ${this.busy ? 'Dispatching…' : `Dispatch ${count} lane${count === 1 ? '' : 's'}`}
            </button>`
          : html`<span class="notice" role="status">Every ticket has its run.</span>`}
        <button
          type="button"
          class="btn quiet"
          data-testid="dispatch-card-as-message"
          ?disabled=${this.busy}
          @click=${() => this.dispatchEvent(new CustomEvent('as-message'))}
        >
          ${count ? 'Send as a message instead' : 'Done'}
        </button>
      </footer>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'dispatch-card': DispatchCard;
  }
}
