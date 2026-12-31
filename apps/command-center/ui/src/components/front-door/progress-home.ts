import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, query, state } from 'lit/decorators.js';

import {
  type DecisionListResult,
  type DispatchQueueListResult,
  filterPlanMultiplexerInputs,
  runDisplayTitle,
  type RunListRow,
  type SlotStatus,
  WORK_PANEL_FIELD,
  WORKBENCH_SEL_FIELD,
  type WorkPanelTab,
} from '@farmslot/protocol';
import { pendingDispatches } from '@farmslot/protocol/client-cache';

import './command-bar.js';
import './idea-board.js';
import './needs-call-list.js';
import '../project-packs/farm-entry.js';

import { decisionsQuery, type GlobalFilters, queueQuery } from '../../state.js';
import { colors, fonts, radii } from '../../styles/theme-tokens.js';
import { viewBinding, ViewStateBindings } from '../../utils/view-state.js';
import type { AppShellHost } from '../app-shell/types.js';
import { sidebarRunRoute } from '../app-shell-nav-model.js';
import { buildNeedsYouQueue, selectShellWaitingSessions } from '../decisions/needs-you-model.js';
import { activeRunsForGlobalFilters } from '../runs/active-runs-filter.js';
import { renderObservableWork } from '../shared/observable-work-strip.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';
import { nativeSessionHref } from '../terminal/split-view-model.js';

import { type ActiveWorkRow, activeWorkRows, sessionRowKey } from './active-work-model.js';
import type { CommandBarMode } from './command-bar.js';
import { frontDoorStyles } from './front-door-styles.js';
import { leadSessionLabel, type LeadSessions } from './lead-mode-model.js';

const ROWS_SHOWN = 12;
const QUEUED_SHOWN = 3;

/**
 * Progress Home: the Command Bar, what waits on a person, the work in progress and the Ideas
 * queue. It only reads. No agent session starts until the operator sends or presses something.
 */
@customElement('progress-home')
export class ProgressHome extends LitElement {
  @property({ attribute: false }) runs: readonly RunListRow[] = [];
  @property({ attribute: false }) slots: SlotStatus[] = [];
  @property({ attribute: false }) filters: GlobalFilters = { projects: [], machines: [] };
  @property({ attribute: false }) sessions: LeadSessions = new Map();
  @property({ attribute: false }) shell?: AppShellHost;
  /** The row whose Work Inspector is open. */
  @state() private selected = '';
  @state() private panel: 'closed' | WorkPanelTab = 'closed';
  @state() private inspectorReady = false;
  @state() private inspectorError = '';
  @state() private allRows = false;
  @query('command-bar') private bar!: HTMLElementTagNameMap['command-bar'];
  private readonly decisions = new ResourceQueryController<DecisionListResult>(this);
  private readonly queue = new ResourceQueryController<DispatchQueueListResult>(this);
  private readonly viewState = new ViewStateBindings(this, [
    viewBinding(
      WORKBENCH_SEL_FIELD,
      () => this.selected,
      (value) => {
        this.selected = value;
      },
    ),
    viewBinding(
      WORK_PANEL_FIELD,
      () => this.panel,
      (value) => {
        this.panel = value;
      },
    ),
  ]);

  static styles = [
    frontDoorStyles,
    css`
      :host {
        position: relative;
        display: flex;
        flex: 1;
        min-height: 0;
      }
      .page {
        flex: 1;
        min-width: 0;
        overflow-y: auto;
        padding: 16px clamp(12px, 3vw, 32px) 40px;
      }
      /* The open drawer takes its width from a page that can spare it, and covers a narrower one. */
      .page.beside {
        padding-right: max(clamp(12px, 3vw, 32px), clamp(0px, (100% - 860px) * 999, 422px));
      }
      .inner {
        display: grid;
        gap: 24px;
        max-width: 1280px;
        margin: 0 auto;
      }
      section {
        min-width: 0;
      }
      h2 {
        display: flex;
        align-items: baseline;
        gap: 8px;
        margin: 0 0 8px;
        font-size: ${unsafeCSS(fonts.sizeMd)};
      }
      .rows {
        display: grid;
        gap: 6px;
        margin: 0;
        padding: 0;
        list-style: none;
      }
      .row {
        display: block;
        width: 100%;
        padding: 8px 12px;
        border: 1px solid ${unsafeCSS(colors.bgCardHover)};
        border-radius: ${unsafeCSS(radii.md)};
        background: ${unsafeCSS(colors.bgCard)};
        color: inherit;
        text-align: left;
        text-decoration: none;
      }
      .row:hover,
      .row[aria-expanded='true'] {
        border-color: ${unsafeCSS(colors.accent)};
        background: ${unsafeCSS(colors.bgCardHover)};
        text-decoration: none;
      }
      .head {
        display: flex;
        gap: 10px;
      }
      .name {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .queued {
        min-width: 0;
        border-color: ${unsafeCSS(colors.accent)};
      }
      /* Neither a long name nor a long reason takes the whole row. */
      .queued .name {
        flex: 0 1 auto;
        min-width: 50%;
      }
      .queued .muted {
        flex: 1;
        min-width: 30%;
        overflow: hidden;
        text-align: right;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .more {
        margin-top: 8px;
      }
    `,
  ];

  override connectedCallback(): void {
    super.connectedCallback();
    this.decisions.setQuery(decisionsQuery);
    this.queue.setQuery(queueQuery);
  }

  protected override willUpdate(): void {
    if (this.panel !== 'closed' && !this.inspectorReady && !this.inspectorError)
      void this.loadInspector();
  }

  private async loadInspector(): Promise<void> {
    try {
      await import('../chat/native-work-inspector.js');
      this.inspectorReady = true;
    } catch (error) {
      this.inspectorError = `The Work Inspector did not load: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  async focusBar(mode: CommandBarMode): Promise<void> {
    await this.updateComplete;
    this.renderRoot.querySelector('.page')?.scrollTo({ top: 0 });
    await this.bar.focusBar(mode);
  }

  private inspect(key: string): void {
    if (this.selected === key && this.panel !== 'closed') {
      this.closeInspector();
      return;
    }
    this.selected = key;
    this.inspectorError = '';
    if (this.panel === 'closed') this.panel = 'steps';
  }

  private closeInspector(): void {
    const key = this.selected;
    this.panel = 'closed';
    this.selected = '';
    this.renderRoot.querySelector<HTMLElement>(`[data-row="${CSS.escape(key)}"]`)?.focus();
  }

  private renderRow(row: ActiveWorkRow) {
    if (row.kind === 'run') {
      const { run } = row;
      const step = run.steps.find(({ status }) => status === 'running');
      return html`<a class="row" href=${sidebarRunRoute(run)} data-testid="active-work-run">
        <span class="head">
          <span class="name">${runDisplayTitle(run, 120, 'summary').title}</span>
          <span class="muted">${[run.project, run.slotId].filter(Boolean).join(' · ')}</span>
          <span class="tag">${step?.name ?? run.status}</span>
        </span>
      </a>`;
    }
    const name = leadSessionLabel(row.session);
    if (row.kind === 'session')
      return html`<a
        class="row"
        href=${nativeSessionHref(row.session)}
        data-testid="active-work-session"
      >
        <span class="head"
          ><span class="name">${name}</span><span class="tag">Turn running</span></span
        >
      </a>`;
    return html`<button
      type="button"
      class="row"
      data-testid="active-work-unit"
      data-row=${row.key}
      aria-expanded=${String(this.selected === row.key && this.panel !== 'closed')}
      @click=${() => this.inspect(row.key)}
    >
      <span class="head"
        ><span class="name">${row.work.title}</span><span class="muted">${name}</span></span
      >
      ${renderObservableWork(row.work)}
    </button>`;
  }

  private renderActiveWork() {
    const rows = activeWorkRows({
      sessions: this.sessions,
      runs: this.runs,
      slots: this.slots,
      filters: this.filters,
      copilot: this.shell?.pinnedCopilotSession,
    });
    const shown = this.allRows ? rows : rows.slice(0, ROWS_SHOWN);
    return html`<section aria-labelledby="active-work" data-testid="home-active-work">
      <h2 id="active-work">Active work <span class="muted">${rows.length}</span></h2>
      ${rows.length
        ? html`<ul class="rows">
            ${shown.map((row) => html`<li>${this.renderRow(row)}</li>`)}
          </ul>`
        : html`<p class="muted">Nothing is running.</p>`}
      ${rows.length > ROWS_SHOWN
        ? html`<button
            type="button"
            class="btn more"
            @click=${() => {
              this.allRows = !this.allRows;
            }}
          >
            ${this.allRows ? 'Show fewer' : `Show all ${rows.length}`}
          </button>`
        : nothing}
    </section>`;
  }

  private renderNeedsCall() {
    const { shell, filters, slots } = this;
    const { data, error } = this.decisions.state;
    const { urgent } = buildNeedsYouQueue({
      decisions: data?.decisions ?? [],
      waitingSessions: shell ? selectShellWaitingSessions(shell) : [],
      activeRuns: activeRunsForGlobalFilters(this.runs, filters, slots),
      filters,
      slots,
    });
    return html`<section aria-labelledby="needs-call" data-testid="home-needs-call">
      <h2 id="needs-call">Needs your call <span class="muted">${urgent.length}</span></h2>
      ${error ? html`<p class="error" role="alert">${error.message}</p>` : nothing}
      ${data || urgent.length
        ? html`<needs-call-list .items=${urgent}></needs-call-list>`
        : error
          ? nothing
          : html`<p class="muted">Reading decisions…</p>`}
    </section>`;
  }

  /** Dispatches still waiting for a slot. Nothing is shown while none are. */
  private renderPendingDispatches() {
    const { queueItems } = filterPlanMultiplexerInputs({
      runs: [],
      slots: this.slots,
      queueItems: this.queue.state.data?.items ?? [],
      ...this.filters,
    });
    const pending = pendingDispatches(queueItems);
    if (!pending.length) return nothing;
    return html`<a class="row queued" href="#plan?tab=queue" data-testid="home-pending-dispatches">
      <span>Dispatch queue (${pending.length}) ›</span>
      ${pending.slice(0, QUEUED_SHOWN).map(
        (item) =>
          html`<span class="head">
            <span class="name">${item.label || item.ticketOrPr}</span>
            <span class="muted">${item.waitingReason || item.status}</span>
          </span>`,
      )}
    </a>`;
  }

  /** The selected chat keeps its drawer after its unit finishes, until the operator closes it. */
  private get inspected() {
    if (this.panel === 'closed') return undefined;
    return [...this.sessions.values()].find((session) => sessionRowKey(session) === this.selected);
  }

  override render() {
    const { inspected, panel } = this;
    const work = inspected?.observableWork;
    const beside = Boolean(work && this.inspectorReady);
    return html`<div class="page ${beside ? 'beside' : ''}" data-testid="progress-home">
        <div class="inner">
          <farm-import-card></farm-import-card>
          <command-bar .shell=${this.shell} .sessions=${this.sessions}></command-bar>
          ${this.renderNeedsCall()} ${this.renderPendingDispatches()} ${this.renderActiveWork()}
          ${this.inspectorError
            ? html`<p class="error" role="alert">${this.inspectorError}</p>`
            : nothing}
          <section aria-labelledby="ideas" data-testid="home-ideas">
            <h2 id="ideas">Ideas</h2>
            <idea-board .projects=${this.filters.projects}></idea-board>
          </section>
        </div>
      </div>
      ${work && inspected && this.inspectorReady && panel !== 'closed'
        ? html`<native-work-inspector
            data-testid="work-inspector"
            .session=${inspected}
            .work=${work}
            .chatHref=${nativeSessionHref(inspected)}
            .tab=${panel}
            @tab-change=${(event: CustomEvent<WorkPanelTab>) => {
              this.panel = event.detail;
            }}
            @close=${() => this.closeInspector()}
          ></native-work-inspector>`
        : nothing}`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'progress-home': ProgressHome;
  }
}
