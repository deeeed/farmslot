import { html, LitElement, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  type DropListResult,
  type FleetStatusResult,
  Methods,
  type NativeSessionInfo,
  type NativeSessionObservableWork,
  type NativeSessionWorkArtifact,
  type NativeSessionWorkReadResult,
  type NativeWorkspaceChangesResult,
  resolveSessionWorkLinkDrops,
  WORK_PANEL_TABS,
  type WorkbenchGetResult,
  workbenchRowKey,
  type WorkPanelTab,
} from '@farmslot/protocol';
import { nativeObservationQuery, resourceQuery } from '@farmslot/protocol/client-cache';
import {
  type HeldWork,
  heldWorkDetail,
  holdWork,
  type NativeSessionAnalytics,
  pickedWork,
  pickWork,
  WORK_STEP_TONES,
  workAskOutcome,
  workDetailProblem,
  workHistoryItems,
  type WorkInspectorHeader,
  workInspectorHeader,
  type WorkPick,
  workReadParams,
  workTabs,
} from '@farmslot/protocol/native-session-models';

import { getResourceNativeOwnerId } from '../../resource-cache.js';
import { fleetQuery } from '../../state.js';
import { isPrimaryUnmodifiedClick } from '../app-shell/anchor-navigation.js';
import { DiffTestFilterController } from '../shared/diff-test-filter-controller.js';
import { readFailureText, ResourceQueryController } from '../shared/resource-query-controller.js';

import { linkedWorkItems } from './native-linked-work-bar.js';
import { renderGitTab } from './native-work-inspector-git.js';
import { workInspectorStyles } from './native-work-inspector-styles.js';
import {
  renderAskOptions,
  renderHealthTab,
  renderProofsTab,
  renderStepsTab,
  renderWorkHistory,
  type WorkInspectorData,
} from './native-work-inspector-tabs.js';

/**
 * The Work Inspector: everything known about the Observable Work unit of one chat. The unit's
 * agent writes it, the worktree's node checks and reads it, and this only shows it. It reads again
 * when the chat's live row says something moved, never on a timer.
 */
@customElement('native-work-inspector')
export class NativeWorkInspector extends LitElement {
  @property({ attribute: false }) session?: NativeSessionInfo;
  @property({ attribute: false }) work?: NativeSessionObservableWork;
  @property({ attribute: false }) analytics?: NativeSessionAnalytics | null;
  @property() activeToolName?: string;
  @property({ attribute: false }) rollOver?: () => void;
  /** Where the unit's chat opens. Absent where that chat is already on screen. */
  @property() chatHref?: string;
  @property() tab: WorkPanelTab = 'steps';

  /** Kept while the next revision loads, so an update never blanks the drawer. */
  @state() private held?: HeldWork & { session: string };
  @state() private picked?: WorkPick;
  @state() private openSteps: ReadonlySet<string> = new Set();
  @state() private openArtifact?: string;

  private shownId?: string;
  /** The revision whose files the open Git tab last read. */
  private gitRevision?: string;

  private readonly detailQuery = new ResourceQueryController<NativeSessionWorkReadResult>(
    this,
    ({ data }) => {
      // Not loaded yet keeps the last one; a node that answers `null` has none to show.
      if (data) this.held = { session: this.sessionKey(), ...holdWork(data) };
    },
  );
  /** Named by its digest, so an open preview stays right while the next revision loads. */
  @state() private artifact?: NativeSessionWorkArtifact;
  private readonly artifactQuery = new ResourceQueryController<NativeSessionWorkReadResult>(
    this,
    ({ data }) => {
      if (data?.artifact) this.artifact = data.artifact;
    },
  );
  private readonly linksQuery = new ResourceQueryController<WorkbenchGetResult>(this);
  private readonly dropsQuery = new ResourceQueryController<DropListResult>(this);
  private readonly changesQuery = new ResourceQueryController<NativeWorkspaceChangesResult>(this);
  private readonly _testFilter = new DiffTestFilterController(this);
  private readonly slotsQuery = new ResourceQueryController<FleetStatusResult>(this);

  static styles = workInspectorStyles;

  private sessionKey(): string {
    return `${this.session?.executionNodeId}/${this.session?.id}`;
  }

  /** What the last answers for this very session hold. */
  private answers(): HeldWork {
    return this.held?.session === this.sessionKey() ? this.held : {};
  }

  private pick(id: string): void {
    this.picked = this.work && pickWork(this.work, id);
    void this.updateComplete.then(() =>
      this.renderRoot.querySelector<HTMLElement>('.history [aria-pressed="true"]')?.focus(),
    );
  }

  protected override willUpdate(changed: PropertyValues<this>): void {
    const { session, work } = this;
    if (!session || !work) return;
    const was = changed.get('session');
    if (was && was.id !== session.id) this.picked = undefined;
    const shown = pickedWork(work, this.picked?.id, this.answers());
    if (shown.id !== this.shownId) {
      this.shownId = shown.id;
      this.openSteps = new Set();
      this.openArtifact = undefined;
    }
    const pick = shown.id === work.id ? undefined : this.picked;
    this.detailQuery.setQuery(
      resourceQuery(Methods.NATIVE_SESSION_WORK_READ, workReadParams(session, work, { pick })),
    );
    this.artifactQuery.setQuery(
      this.openArtifact
        ? resourceQuery(
            Methods.NATIVE_SESSION_WORK_READ,
            workReadParams(session, work, { pick, artifact: this.openArtifact }),
          )
        : undefined,
    );
    // The links belong to two tabs, so a drawer that shows neither never asks for them.
    if (this.tab === 'git' || this.tab === 'proofs') {
      const { executionNodeId, id: sessionId } = session;
      const key = workbenchRowKey({ entity: 'native', executionNodeId, sessionId });
      this.linksQuery.setQuery(resourceQuery(Methods.WORKBENCH_GET, { key }));
      if (session.workLinks?.dropIds.length)
        this.dropsQuery.setQuery(resourceQuery(Methods.DROP_LIST, {}));
    }
    const git = this.tab === 'git';
    const owner = getResourceNativeOwnerId();
    const { id: sessionId, executionNodeId } = session;
    this.changesQuery.setQuery(
      git && owner
        ? nativeObservationQuery(
            Methods.NATIVE_SESSION_WORKSPACE_CHANGES,
            { sessionId, executionNodeId },
            owner,
          )
        : undefined,
    );
    // The unit moved, so its files probably did too. An opened tab reads them by itself.
    const { revision } = workReadParams(session, work);
    const moved = git && this.gitRevision !== undefined && this.gitRevision !== revision;
    this.gitRevision = git ? revision : undefined;
    if (moved) void this.changesQuery.retry();
    this.slotsQuery.setQuery(git && session.project ? fleetQuery : undefined);
  }

  private select(tab: WorkPanelTab): void {
    this.dispatchEvent(new CustomEvent<WorkPanelTab>('tab-change', { detail: tab }));
  }

  /** Arrow keys move between tabs, as the tab pattern asks. */
  private tabKey(event: KeyboardEvent): void {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const count = WORK_PANEL_TABS.length;
    const next = WORK_PANEL_TABS[(WORK_PANEL_TABS.indexOf(this.tab) + step + count) % count]!;
    this.select(next);
    this.renderRoot.querySelector<HTMLElement>(`#tab-${next}`)?.focus();
  }

  private renderHeader(header: WorkInspectorHeader) {
    const { proof, segments, progress, openAsk } = header;
    return html`<header>
      <div class="row">
        <h2>${header.title}</h2>
        ${this.chatHref
          ? html`<a
              class="open"
              href=${this.chatHref}
              data-testid="work-inspector-open-chat"
              @click=${(event: MouseEvent) => {
                // Opened in another tab, this page keeps its drawer.
                if (isPrimaryUnmodifiedClick(event)) this.dispatchEvent(new CustomEvent('close'));
              }}
              >Open chat</a
            >`
          : nothing}
        <button
          type="button"
          data-testid="work-inspector-close"
          @click=${() => this.dispatchEvent(new CustomEvent('close'))}
        >
          Hide
        </button>
      </div>
      <div class="row">
        <span class="pill" data-testid="work-inspector-state" data-tone=${header.stateTone}
          >${header.stateLabel}</span
        >
        ${proof
          ? html`<span class="pill" data-testid="work-inspector-proof" data-tone=${proof.tone}
              >${proof.label}</span
            >`
          : nothing}
        <span class="mono muted">${header.place}</span>
      </div>
      ${progress
        ? html`<div class="row">
              <strong>${header.progressText}</strong><span class="muted">${header.label}</span>
            </div>
            <div
              class=${segments ? 'segments' : 'bar'}
              data-tone=${segments ? nothing : 'accent'}
              role="progressbar"
              aria-label=${header.progressText}
              aria-valuemin="0"
              aria-valuemax=${progress.total}
              aria-valuenow=${progress.completed}
            >
              ${segments
                ? segments.map((status) => html`<span data-tone=${WORK_STEP_TONES[status]}></span>`)
                : html`<div style=${`width:${progress.percent}%`}></div>`}
            </div>`
        : nothing}
      ${openAsk
        ? html`<div class="ask" role="status" tabindex="0" data-testid="work-inspector-ask">
            <strong data-tone="warn">Needs decision</strong>
            <div>${openAsk.prompt}</div>
            ${renderAskOptions(openAsk)}
            <small class="muted"
              >${openAsk.reply
                ? workAskOutcome(openAsk)
                : 'Answer in the chat. Only the agent writes its unit.'}</small
            >
          </div>`
        : nothing}
    </header>`;
  }

  private renderTab(data: WorkInspectorData) {
    if (this.tab === 'proofs')
      return renderProofsTab(data, {
        open: this.openArtifact,
        artifact: this.artifact?.sha256 === this.openArtifact ? this.artifact : undefined,
        error: readFailureText(this.artifactQuery),
        toggle: (sha256) => {
          this.openArtifact = this.openArtifact === sha256 ? undefined : sha256;
        },
      });
    if (this.tab === 'git')
      return renderGitTab(
        {
          ...data,
          changes: this.changesQuery.state.data,
          slots: this.slotsQuery.state.data?.fleet.slots,
          slotsFailed: Boolean(readFailureText(this.slotsQuery)),
          testFilter: this._testFilter,
        },
        (tab) => this.select(tab),
      );
    if (this.tab === 'health') return renderHealthTab(data, this.rollOver);
    return renderStepsTab(data, this.openSteps, (id) => {
      const open = new Set(this.openSteps);
      if (!open.delete(id)) open.add(id);
      this.openSteps = open;
    });
  }

  override render() {
    const { session, work: current } = this;
    if (!session || !current) return nothing;
    const answers = this.answers();
    const work = pickedWork(current, this.picked?.id, answers);
    const detail = heldWorkDetail(work, answers.detail);
    const links = this.linksQuery.state.data?.detail;
    const drops = this.dropsQuery.state.data?.drops;
    const now = Date.now();
    const data: WorkInspectorData = {
      session,
      work,
      ...(detail ? { detail } : {}),
      ...(links ? { links } : {}),
      drops,
      items: resolveSessionWorkLinkDrops(
        linkedWorkItems(links?.workLinks ?? session.workLinks),
        drops,
        now,
      ),
      analytics: this.analytics,
      activeToolName: this.activeToolName,
      now,
    };
    const problem = workDetailProblem(readFailureText(this.detailQuery), session.executionNodeId);
    const prs = links?.prs.length ?? session.workLinks?.prs.length ?? 0;
    return html`${this.renderHeader(workInspectorHeader(work, detail, session.executionNodeId))}
      ${renderWorkHistory(workHistoryItems(current, answers.history, work.id), (id) =>
        this.pick(id),
      )}
      <div
        role="tablist"
        aria-label="Work Inspector"
        @keydown=${(event: KeyboardEvent) => this.tabKey(event)}
      >
        ${workTabs(work, detail, prs).map(
          ({ id, label, count }) =>
            html`<button
              type="button"
              role="tab"
              id=${`tab-${id}`}
              data-testid=${`work-tab-${id}`}
              aria-selected=${String(this.tab === id)}
              aria-controls="panel"
              tabindex=${this.tab === id ? 0 : -1}
              @click=${() => this.select(id)}
            >
              ${label} ${count ? html`<span class="muted">${count}</span>` : nothing}
            </button>`,
        )}
      </div>
      <div
        id="panel"
        role="tabpanel"
        aria-labelledby=${`tab-${this.tab}`}
        data-testid=${`work-panel-${this.tab}`}
      >
        ${problem
          ? html`<div data-tone="warn" role="status" data-testid="work-detail-problem">
              ${problem}
            </div>`
          : nothing}
        ${this.renderTab(data)}
      </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'native-work-inspector': NativeWorkInspector;
  }
}
