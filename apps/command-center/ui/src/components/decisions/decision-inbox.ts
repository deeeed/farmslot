import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';

import type {
  DecisionListResult,
  ImprovementApplyResult,
  ImprovementDiffPayload,
  PendingDecision,
  RunListRow,
  SlotStatus,
} from '@farmslot/protocol';
import {
  buildRunDecisionActionRequest,
  formatDecisionTypeLabel as typeLabel,
  improvementApplyOutcome,
  Methods,
} from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';
import { decisionScreen, isResultDecision } from '@farmslot/review-dispatch';

import { gateway } from '../../gateway-client.js';
import { type AppState, getState, isHydrating, subscribe as subscribeState } from '../../state.js';
import { shortcutFocus } from '../../utils/keyboard-focus.js';
import { navigateHash } from '../../utils/url-state.js';
import { viewBinding, ViewStateBindings } from '../../utils/view-state.js';
import {
  buildDecisionCopilotPrompt,
  dispatchCopilotPromptRequest,
} from '../chat/copilot-handoff-prompts.js';
import { activeRunsForGlobalFilters } from '../runs/active-runs-filter.js';
import { DiffTestFilterController } from '../shared/diff-test-filter-controller.js';
import { canActOn } from '../shared/resource-query-controller.js';
import { renderRunTitle } from '../shared/run-title.js';

import {
  actionStyle,
  renderDecisionChecks,
  renderDecisionMeta,
  renderLearningsDraftCard,
  typeColor,
} from './decision-card-renderers.js';
import { renderImprovementCard } from './decision-improvement-renderer.js';
import { assertInboxDecisionReady, resolveInboxDecision } from './decision-inbox-actions.js';
import { decisionInboxStyles } from './decision-inbox-styles.js';
import { renderRetrospectiveCard } from './decision-retrospective-renderer.js';
import { NeedsYouKeyboard, type NeedsYouKeyboardHost } from './needs-you-keyboard.js';
import {
  buildNeedsYouQueue,
  NEEDS_YOU_FILTER_FIELD,
  type NeedsYouFilter,
  needsYouFilterCounts,
  type NeedsYouItem,
  needsYouItems,
  type NeedsYouQueue,
  retainNeedsYouKey,
} from './needs-you-model.js';
import {
  decisionGateHref,
  needsYouLink,
  renderLearningsBucket,
  renderNeedsYouBadges,
  renderNeedsYouEmpty,
  renderNeedsYouHeader,
  renderNeedsYouRow,
  renderNeedsYouSection,
} from './needs-you-renderers.js';
import { needsYouStyles } from './needs-you-styles.js';
import { WaitingNativeSessionsController } from './waiting-native-sessions.js';

/** Keeps the shown waits current while nothing else changes. */
const AGE_REFRESH_MS = 30_000;

@customElement('decision-inbox')
export class DecisionInbox extends LitElement implements NeedsYouKeyboardHost {
  @property() selectedDecisionId = '';
  @state() private _decisions: PendingDecision[] = [];
  @state() private _filterProjects: string[] = [];
  @state() private _filterMachines: string[] = [];
  @state() private _resolving: Set<string> = new Set();
  @state() private _newIds: Set<string> = new Set();
  @state() private _chatInputs: Map<string, string> = new Map();
  @state() private _chatResponses: Map<string, string> = new Map();
  @state() private _chatSending: Set<string> = new Set();
  @state() private _applyToast: Map<string, string> = new Map();
  @state() private _livePayloads: Map<string, ImprovementDiffPayload> = new Map();
  @state() private _hydrating = false;
  @state() private _observation: ResourceQueryState<DecisionListResult> = { status: 'loading' };
  @state() private _resolveErrors = new Map<string, string>();
  private readonly _testFilter = new DiffTestFilterController(this);
  private readonly _waitingSessions = new WaitingNativeSessionsController(this);
  @state() private _filter: NeedsYouFilter = 'all_urgent';
  @state() private _runs: readonly RunListRow[] = [];
  private _slots: readonly SlotStatus[] = [];
  private _activeKey = '';
  private _shownItems: readonly NeedsYouItem[] = [];
  private _ageTimer?: ReturnType<typeof setInterval>;
  readonly keyboard = new NeedsYouKeyboard(this);
  readonly displayChoices = new ViewStateBindings(this, [
    viewBinding(
      NEEDS_YOU_FILTER_FIELD,
      () => this._filter,
      (value) => this._setFilter(value),
    ),
  ]);

  private _unsubState?: () => void;

  static styles = [decisionInboxStyles, needsYouStyles];

  connectedCallback() {
    super.connectedCallback();
    // Initialize from current state immediately
    this._syncFromState(getState());
    // Subscribe for future updates
    this._unsubState = subscribeState((s) => {
      this._syncFromState(s);
    });
    this._ageTimer = setInterval(() => this.requestUpdate(), AGE_REFRESH_MS);
  }

  get activeKey(): string {
    return this._activeKey;
  }

  set activeKey(key: string) {
    if (key === this._activeKey) return;
    this._activeKey = key;
    this.requestUpdate();
  }

  shownKeys(): readonly string[] {
    return this._shownItems.map((item) => item.key);
  }

  /** Enter: the screen that answers the row. */
  openRow(key: string): void {
    const item = this._shownItems.find((candidate) => candidate.key === key);
    if (item) navigateHash(needsYouLink(item).href);
  }

  private _setFilter(filter: NeedsYouFilter): void {
    this._filter = filter;
    this.activeKey = '';
  }

  private _syncFromState(s: AppState) {
    this._filterProjects = s.globalFilters.projects;
    this._filterMachines = s.globalFilters.machines;
    this._waitingSessions.syncContext(s.globalFilters.machines, s.fleet?.slots, s.workspaceAccess);
    this._runs = s.runs;
    this._hydrating = isHydrating(s, 'decisions');
    this._observation = s.decisionsObservation;
    // Observed slots give each gate its real machine and project for filtering
    if (s.fleet?.slots) this._slots = s.fleet.slots;
    const sorted = [...s.decisions].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
    // Detect newly added decisions for highlight animation
    const oldIds = new Set(this._decisions.map((d) => d.id));
    for (const d of sorted) {
      if (!oldIds.has(d.id)) {
        this._newIds = new Set([...this._newIds, d.id]);
        setTimeout(() => {
          this._newIds = new Set([...this._newIds].filter((id) => id !== d.id));
        }, 2500);
      }
    }
    // Remove resolved from resolving set
    const currentIds = new Set(sorted.map((d) => d.id));
    this._resolving = new Set([...this._resolving].filter((id) => currentIds.has(id)));
    this._decisions = sorted;
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this._unsubState?.();
    clearInterval(this._ageTimer);
  }

  private get _canAct(): boolean {
    return canActOn(this._observation);
  }

  private _assertReady(decision: PendingDecision): Promise<PendingDecision> {
    return assertInboxDecisionReady(decision.id);
  }

  private _queue(): NeedsYouQueue {
    const filters = { projects: this._filterProjects, machines: this._filterMachines };
    return buildNeedsYouQueue({
      decisions: this._decisions,
      waitingSessions: this._waitingSessions.waitingSessions,
      activeRuns: activeRunsForGlobalFilters(this._runs, filters, this._slots),
      filters,
      slots: this._slots,
    });
  }

  /** The rows to show. A decision opened by its own link shows alone, whatever the filter. */
  private _itemsToShow(queue: NeedsYouQueue): NeedsYouItem[] {
    if (!this.selectedDecisionId) return needsYouItems(queue, this._filter);
    return [...queue.urgent, ...queue.learnings].filter(
      (item) => item.kind === 'decision' && item.decision.id === this.selectedDecisionId,
    );
  }

  private async _resolve(decision: PendingDecision, actionId: string) {
    const decisionId = decision.id;
    if (this._resolving.has(decisionId)) return;
    this._resolveErrors = new Map([...this._resolveErrors].filter(([id]) => id !== decisionId));
    // The answer starts busy, since a paced inbox is reread before it is sent.
    this._resolving = new Set([...this._resolving, decisionId]);
    try {
      await this._assertReady(decision);
      if (this._handleRoadmapPromotionAction(decision, actionId)) return;
      if (decision.type === 'improvement' && actionId === 'apply') {
        await this._applyImprovement(decision);
        return;
      }
      await resolveInboxDecision(decisionId, actionId, decision);
    } catch (error) {
      this._resolveErrors = new Map([
        ...this._resolveErrors,
        [decisionId, error instanceof Error ? error.message : String(error)],
      ]);
    } finally {
      this._resolving = new Set([...this._resolving].filter((id) => id !== decisionId));
    }
  }

  private _handleRoadmapPromotionAction(decision: PendingDecision, actionId: string): boolean {
    const context = decision.context as { kind?: string; route?: string } | undefined;
    const payload = decision.payload as
      | { kind?: string; route?: string; promotionRoute?: string }
      | undefined;
    if (context?.kind !== 'roadmap-promotion' && payload?.kind !== 'roadmap-promotion') {
      return false;
    }
    const route = payload?.route ?? context?.route;
    if (!route) return false;
    if (actionId === 'review-promotion') {
      navigateHash(payload?.promotionRoute ?? withHashParam(route, 'promote', '1'));
      return true;
    }
    if (actionId === 'open-roadmap') {
      navigateHash(route);
      return true;
    }
    if (actionId === 'revise-runner') {
      navigateHash(withHashParam(route, 'runnerPicker', '1'));
      return true;
    }
    return false;
  }

  private _askCopilot(decision: PendingDecision) {
    if (gateway.workspaceAccess !== 'farm') return;
    const runId = decision.runMeta?.runId ?? undefined;
    dispatchCopilotPromptRequest(this, {
      prompt: buildDecisionCopilotPrompt(decision),
      intent: 'diagnostic-readonly',
      sourceSurface: 'decisions',
      ...(runId ? { runId } : {}),
      contextOverride: {
        surfaceId: 'decisions',
        ...(runId ? { selectedRunId: runId } : {}),
        affordances: ['decision-diagnosis', 'action-recommendation'],
      },
    });
  }

  /** Whether this decision was opened on its own. In the list, cards only link to their screen. */
  private _isOpened(decision: PendingDecision): boolean {
    return decision.id === this.selectedDecisionId;
  }

  private _handleDecisionKeydown(event: KeyboardEvent, decision: PendingDecision) {
    if (!this._isOpened(decision)) return;
    if (!/^[1-9]$/.test(event.key) || isResultDecision(decision)) return;
    // A digit typed into the card's message box, or Cmd+1, is not an answer.
    if (event.metaKey || event.ctrlKey || event.altKey || shortcutFocus(event).editable) return;
    // A held key would go on to answer again.
    if (event.repeat) return;
    const action = decision.actions[Number(event.key) - 1];
    if (!action) return;
    event.preventDefault();
    void this._resolve(decision, action.id);
  }

  private async _applyImprovement(decision: PendingDecision) {
    const decisionId = decision.id;
    const runId = decision.runMeta?.runId;
    this._resolving = new Set([...this._resolving, decisionId]);
    try {
      await this._assertReady(decision);
      if (!runId) throw new Error('Improvement decision is missing its run');
      const request = buildRunDecisionActionRequest({ runId, decision, actionId: 'apply' });
      const res = (await gateway.request(request.method, request.params)) as ImprovementApplyResult;
      // Refusals keep the card pending server-side; "0 files applied,
      // validation passed" must read as a failure, not success.
      const { passed, message: msg } = improvementApplyOutcome(res);
      this._applyToast = new Map([
        ...this._applyToast,
        [decisionId, passed ? `ok:${msg}` : `fail:${msg}`],
      ]);
      if (passed) {
        // gateway will remove decision from inbox; clear toast after delay
        setTimeout(() => {
          this._applyToast = new Map([...this._applyToast].filter(([k]) => k !== decisionId));
        }, 4000);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this._applyToast = new Map([...this._applyToast, [decisionId, `fail:${msg}`]]);
    } finally {
      this._resolving = new Set([...this._resolving].filter((id) => id !== decisionId));
    }
  }

  private async _sendChat(decision: PendingDecision) {
    const decisionId = decision.id;
    const runId = decision.runMeta?.runId;
    const message = this._chatInputs.get(decisionId) ?? '';
    if (!message.trim()) return;
    this._chatSending = new Set([...this._chatSending, decisionId]);
    try {
      await this._assertReady(decision);
      const res = (await gateway.request(Methods.IMPROVEMENT_CHAT, {
        runId,
        decisionId,
        message,
      })) as { text: string; updatedChanges?: unknown };
      this._chatResponses = new Map([...this._chatResponses, [decisionId, res.text ?? '']]);
      this._chatInputs = new Map([...this._chatInputs, [decisionId, '']]);
      // If the server returned updated proposed changes, store them for live re-render
      if (res?.updatedChanges) {
        const current =
          this._livePayloads.get(decisionId) ??
          (decision.payload as ImprovementDiffPayload | undefined);
        if (current) {
          const updated: ImprovementDiffPayload = {
            ...current,
            proposedChanges: res.updatedChanges as ImprovementDiffPayload['proposedChanges'],
          };
          this._livePayloads = new Map([...this._livePayloads, [decisionId, updated]]);
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this._chatResponses = new Map([...this._chatResponses, [decisionId, `Error: ${msg}`]]);
    } finally {
      this._chatSending = new Set([...this._chatSending].filter((id) => id !== decisionId));
    }
  }

  private _renderImprovement(d: PendingDecision) {
    return renderImprovementCard({
      payload: this._livePayloads.get(d.id) ?? (d.payload as ImprovementDiffPayload | undefined),
      summary: !this._isOpened(d),
      testFilter: this._testFilter,
      canAct: this._canAct,
      chatInput: this._chatInputs.get(d.id) ?? '',
      chatResponse: this._chatResponses.get(d.id),
      sending: this._chatSending.has(d.id),
      toast: this._applyToast.get(d.id),
      onChatInput: (value) => {
        this._chatInputs = new Map([...this._chatInputs, [d.id, value]]);
      },
      onChatSend: () => void this._sendChat(d),
    });
  }

  private _renderDecision(item: Extract<NeedsYouItem, { kind: 'decision' }>, nowMs: number) {
    const d = item.decision;
    const color = typeColor(d.type);
    const active = item.key === this._activeKey;
    return html`
      <div
        class="decision ${this._newIds.has(d.id) ? 'new' : ''}"
        tabindex="0"
        data-needs-you-key=${item.key}
        ?data-active=${active}
        @keydown=${(event: KeyboardEvent) => this._handleDecisionKeydown(event, d)}
      >
        <div class="decision-top">
          <div
            class="type-icon"
            style="background:${color}22; color:${color}"
            title=${d.type}
            aria-label=${`Decision type: ${typeLabel(d.type)}`}
          >
            ${item.kindLabel}
          </div>
          <span class="decision-title">${item.title}</span>
        </div>
        ${renderNeedsYouBadges(item, nowMs)} ${d.runMeta ? renderDecisionMeta(d.runMeta) : nothing}
        ${d.runMeta?.summary ? renderRunTitle(d.runMeta, 'decision-summary') : nothing}
        <div class="decision-desc">${d.description}</div>
        ${renderDecisionChecks(d)}
        ${d.type === 'retrospective' ? renderRetrospectiveCard(d) : nothing}
        ${d.type === 'improvement' ? this._renderImprovement(d) : nothing}
        ${d.type === 'engine_learnings_draft' ? renderLearningsDraftCard(d) : nothing}
        <div class="decision-actions">${this._renderLinks(item)} ${this._renderActions(d)}</div>
        ${this._resolveErrors.has(d.id)
          ? html`<div class="inbox-error" data-decision-error=${d.id} role="alert">
              ${this._resolveErrors.get(d.id)}
            </div>`
          : nothing}
      </div>
    `;
  }

  private _renderLinks(item: Extract<NeedsYouItem, { kind: 'decision' }>) {
    const { decision } = item;
    const own = decisionGateHref(decision);
    const link = needsYouLink(item);
    const links = [
      link,
      // The roadmap cannot dismiss the request, so its decision stays one click away.
      ...(decisionScreen(decision).screen === 'roadmap'
        ? [{ href: own, label: 'Open decision' }]
        : []),
    ].filter(({ href }) => !this._isOpened(decision) || href !== own);
    return links.map(
      ({ href, label }) =>
        html`<a class="ny-open" data-testid="needs-you-open" href=${href}>${label} →</a>`,
    );
  }

  private _renderActions(d: PendingDecision) {
    const disabled = !this._canAct || this._resolving.has(d.id);
    return html`
      ${gateway.workspaceAccess === 'farm'
        ? html`
            <button
              type="button"
              class="decision-btn decision-ask-copilot-btn"
              data-testid="decision-ask-copilot"
              data-decision-id=${d.id}
              @click=${() => this._askCopilot(d)}
            >
              Ask Co-Pilot
            </button>
          `
        : nothing}
      ${(this._isOpened(d) && !isResultDecision(d) ? d.actions : []).map(
        (action, index) => html`
          <div class="decision-action">
            <button
              class="decision-btn"
              data-action-id=${action.id}
              data-decision-id=${d.id}
              style=${actionStyle(action.style)}
              title=${action.description ?? ''}
              ?disabled=${disabled}
              @click=${() => this._resolve(d, action.id)}
            >
              <span class="decision-shortcut">${index + 1}</span>
              ${action.label}
            </button>
            ${action.description
              ? html`<div class="decision-action-desc">${action.description}</div>`
              : nothing}
          </div>
        `,
      )}
    `;
  }

  /** Tab or a click moves the active row too, so `j` continues from there. */
  private _onRowFocus(event: FocusEvent): void {
    const target = event.target instanceof Element ? event.target : null;
    const key = target?.closest('[data-needs-you-key]')?.getAttribute('data-needs-you-key');
    if (key) this.activeKey = key;
  }

  render() {
    const queue = this._queue();
    const items = this._itemsToShow(queue);
    const keys = items.map((item) => item.key);
    // The next row is marked but not focused, so a refresh never moves the page under the reader.
    this._activeKey = retainNeedsYouKey(this.shownKeys(), keys, this._activeKey);
    this._shownItems = items;
    const counts = needsYouFilterCounts(queue);
    const nowMs = Date.now();
    const single = Boolean(this.selectedDecisionId);
    const section = items[0]?.source === 'review_learnings' ? 'review_learnings' : this._filter;
    const rows = repeat(
      items,
      (item) => item.key,
      (item) =>
        item.kind === 'decision'
          ? this._renderDecision(item, nowMs)
          : renderNeedsYouRow(item, { active: item.key === this._activeKey, nowMs }),
    );
    return html`
      ${renderNeedsYouHeader(counts, this._filter, (filter) => this._setFilter(filter), single)}
      <div class="inbox-body" @focusin=${(event: FocusEvent) => this._onRowFocus(event)}>
        ${items.length > 0
          ? renderNeedsYouSection(section, rows)
          : renderNeedsYouEmpty({
              hydrating: this._hydrating,
              missingDecision: single,
              filtered: this._filterProjects.length > 0 || this._filterMachines.length > 0,
              filter: this._filter,
            })}
        ${single || this._filter === 'review_learnings'
          ? nothing
          : renderLearningsBucket(counts.review_learnings, () =>
              this._setFilter('review_learnings'),
            )}
      </div>
    `;
  }
}

function withHashParam(hash: string, key: string, value: string): string {
  const [route, query = ''] = hash.split('?');
  const params = new URLSearchParams(query);
  params.set(key, value);
  return `${route}?${params.toString()}`;
}

declare global {
  interface HTMLElementTagNameMap {
    'decision-inbox': DecisionInbox;
  }
}
