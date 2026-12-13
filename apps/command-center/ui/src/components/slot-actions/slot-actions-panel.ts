// slot-actions-panel.ts — Shared lifecycle action surface.
//
// Renders the built-in slot actions (Prepare, Release, Refresh, Recycle,
// Cleanup) plus any project-configured slot_actions, with a live output
// panel that streams script.output / script.complete events from the
// gateway. Used by:
//
//   - slot-view sidebar Actions section (inline)
//   - slot-actions-modal (fleet-view "···" menu)
//   - slot-detail (older single-slot view) — migrated separately
//
// Owns its own state + subscriptions. Drop in with `<slot-actions-panel
// slot-id="…"></slot-actions-panel>` and it self-loads.

import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type {
  ScriptComplete,
  ScriptOutput,
  SlotActionListResult,
  SlotActionRunResult,
  SlotActionSummary,
  SlotPrepareStatusResult,
  SlotPrepareStepPayload,
  SlotRefreshResult,
  SlotStatus,
} from '@farmslot/protocol';
import { Events, Methods } from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import '../shared/slot-prepare-options.js';

import { gateway } from '../../gateway-client.js';
import { getState, isFleetCurrent, requireCurrentFleet, subscribe } from '../../state.js';
import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';
import { SLOT_OPERATION_TIMEOUT_MS } from '../../utils/resource-operation-timeout.js';
import { ConfirmActionTimer } from '../shared/confirm-action-model.js';
import { CopyFeedbackTimer } from '../shared/copy-feedback-model.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';
import { runSlotPrepare } from '../shared/slot-prepare-client.js';
import type { SlotPrepareOptionsChangeDetail } from '../shared/slot-prepare-options.js';

type BuiltInSlotActionMethod =
  | typeof Methods.SLOT_RELEASE
  | typeof Methods.SLOT_RECYCLE
  | typeof Methods.SLOT_REFRESH
  | typeof Methods.SLOT_CLEANUP;

@customElement('slot-actions-panel')
export class SlotActionsPanel extends LitElement {
  protected override createRenderRoot() {
    return this;
  }

  @property({ attribute: 'slot-id' }) slotId = '';
  /** Hide the output panel when an embedding view (e.g. slot-view) renders its own. */
  @property({ type: Boolean }) hideOutput = false;
  /** Disable all mutating slot actions (e.g. while slot workspace reads are not current). */
  @property({ type: Boolean }) disabled = false;
  /**
   * Override displayed slot facts for dev harness lifecycle examples.
   * Commands still require the current shared fleet observation.
   */
  @property({ attribute: false }) slotOverride: SlotStatus | null = null;

  @state() private _slot: SlotStatus | null = null;
  private readonly _actionsQuery = new ResourceQueryController<SlotActionListResult>(this);
  @state() private _runningSlotActionIds: string[] = [];
  @state() private _output: string[] = [];
  @state() private _running = false;
  @state() private _requestId = '';
  @state() private _exitCode: number | null = null;
  @state() private _pendingConfirm: string | null = null;
  @state() private _copiedSlotActionId = '';
  /** Which action ID was the user's most recent click — used to spin only that button. */
  @state() private _activeActionId = '';
  /** Captured from a safe-mode refresh that aborted; gates the inline Force Refresh button. */
  @state() private _lastRefreshReason: 'dirty' | 'stale' | undefined = undefined;
  /** Selected prepare profile — empty until profiles load (then the project default ★). */
  @state() private _prepareProfile = '';
  @state() private _prepareStrictProfile = true;
  /** Optional branch for the Prepare surface. Empty keeps the slot's current
   * branch; a value checks that branch out (the warm branch-switch path). */
  @state() private _prepareBranch = '';
  /** Structured prepare sub-steps streamed from the gateway (`slot.prepare.step`),
   * scoped to the active prepare requestId. Carries profile/fallback provenance
   * (ADR-037) so the operator sees which phases ran, not just a raw log. */
  @state() private _prepareSteps: Array<{ name: string; detail: string }> = [];

  private readonly _confirmTimer = new ConfirmActionTimer({
    pendingConfirm: () => this._pendingConfirm,
    setPendingConfirm: (pending) => {
      this._pendingConfirm = pending;
    },
  });
  private readonly _copyFeedback = new CopyFeedbackTimer({
    copiedKey: () => this._copiedSlotActionId,
    setCopiedKey: (key) => {
      this._copiedSlotActionId = key;
    },
  });
  private _unsubs: Array<() => void> = [];

  override connectedCallback() {
    super.connectedCallback();
    if (!this.slotId) return;
    void this._loadSlot();
    this._loadActions();

    this._unsubs.push(
      subscribe(() => {
        this._loadSlot();
        this.requestUpdate();
      }),
    );

    // Strict requestId match. The UI pre-allocates the requestId in
    // `_runAction` and sets `_requestId` BEFORE issuing the request, so
    // the server's emit window is fully covered by a known id. Loose
    // acceptance (matching by `_running` alone) was prone to absorbing
    // unrelated streams from other actions firing on the same WS.
    this._unsubs.push(
      gateway.subscribe(Events.SCRIPT_OUTPUT, (payload: unknown) => {
        const data = payload as ScriptOutput;
        if (!this._requestId || data.requestId !== this._requestId) return;
        this._output = [...this._output, data.data];
      }),
    );

    this._unsubs.push(
      gateway.subscribe(Events.SCRIPT_COMPLETE, (payload: unknown) => {
        const data = payload as ScriptComplete;
        if (!this._requestId || data.requestId !== this._requestId) return;
        this._running = false;
        this._exitCode = data.exitCode;
        this._activeActionId = '';
        void this._loadSlot();
      }),
    );

    // Structured prepare sub-steps (ADR-037). The gateway emits one
    // `slot.prepare.step` per phase / profile-resolution / fallback alongside
    // the raw `script.output` stream; we render them as a clean step list so
    // the operator sees which profile resolved and which phases ran.
    this._unsubs.push(
      gateway.subscribe<SlotPrepareStepPayload>(Events.SLOT_PREPARE_STEP, (data) => {
        if (!this._requestId || data.requestId !== this._requestId) return;
        this._prepareSteps = [...this._prepareSteps, { name: data.name, detail: data.detail }];
      }),
    );
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this._unsubs.forEach((fn) => fn());
    this._unsubs = [];
    this._confirmTimer.clear();
    this._copyFeedback.clear();
  }

  override updated(changed: Map<string, unknown>) {
    if (changed.has('slotOverride') && this.slotOverride) {
      this._slot = this.slotOverride;
    }
    if (changed.has('slotId') && this.slotId) {
      // Reused for a different slot — drop the prior slot's action state so a
      // stale `_requestId` doesn't block reattach to the new slot's prepare.
      this._requestId = '';
      this._running = false;
      this._activeActionId = '';
      this._output = [];
      this._prepareSteps = [];
      this._exitCode = null;
      this._lastRefreshReason = undefined;
      void this._loadSlot();
      this._loadActions();
    }
  }

  private _loadSlot() {
    if (this.slotOverride) {
      this._slot = this.slotOverride;
      return;
    }
    const slot = getState().fleet?.slots.find((row) => row.slot === this.slotId) ?? null;
    if (slot === this._slot) return;
    this._slot = slot;
    if (isFleetCurrent()) void this._reattachIfPreparing();
  }

  // Re-attach to a prepare already running server-side (e.g. after a page
  // reload). The prepare is gateway-mediated and keeps going across reloads;
  // here we recover its requestId + the steps emitted before the reload, then
  // the existing requestId-scoped subscriptions resume the live stream.
  private async _reattachIfPreparing() {
    if (this._running || this._requestId) return;
    if (this._slot?.phase !== 'preparing') return;
    try {
      const status = await gateway.request<SlotPrepareStatusResult>(Methods.SLOT_PREPARE_STATUS, {
        slotId: this.slotId,
      });
      if (!status.preparing || !status.requestId) return;
      this._requestId = status.requestId;
      this._prepareSteps = status.steps;
      this._activeActionId = 'prepare';
      this._running = true;
    } catch (err) {
      // Expected when the gateway is transiently unreachable; recovery is to
      // skip reattach — the panel simply won't show live progress this load.
      console.warn('[slot-actions-panel] prepare reattach failed:', err);
    }
  }

  private _loadActions() {
    this._actionsQuery.setQuery(
      resourceQuery<SlotActionListResult>(Methods.SLOT_ACTION_LIST, { slotId: this.slotId }),
    );
  }

  /** The stored configured actions; a project may declare none, and a failed read shows none. */
  private get _slotActions(): SlotActionSummary[] {
    return this._actionsQuery.state.data?.actions ?? [];
  }

  // ── Built-in actions ──

  private async _runAction<T extends { requestId?: string }>(
    method: BuiltInSlotActionMethod,
    params: Record<string, unknown>,
    actionId: string,
    timeoutMs = SLOT_OPERATION_TIMEOUT_MS,
  ): Promise<T | null> {
    if (this.disabled) return null;
    // Pre-allocate the requestId UI-side so the strict event matchers in
    // connectedCallback know the key BEFORE any script.output frames arrive.
    // Methods that recognise `requestId` in their params (slot.refresh)
    // honour it; methods that don't simply ignore the extra field.
    const reqId = `${actionId}-${crypto.randomUUID()}`;
    this._output = [];
    this._prepareSteps = [];
    this._running = true;
    this._exitCode = null;
    this._requestId = reqId;
    this._activeActionId = actionId;
    this._lastRefreshReason = undefined;
    try {
      this._requireCurrentSlot();
      const result = await gateway.request<T>(method, { ...params, requestId: reqId }, timeoutMs);
      // Methods that short-circuit before emitting script.complete (e.g.
      // safe-mode refresh on dirty tree, or any synchronous slot action)
      // leave `_running` true at this point. Their response itself is the
      // completion signal — flip the spinner off here.
      if (this._running) {
        this._running = false;
        this._exitCode = 0;
        this._activeActionId = '';
        void this._loadSlot();
      }
      return result;
    } catch (err) {
      this._running = false;
      this._activeActionId = '';
      this._output = [`ERROR: ${err instanceof Error ? err.message : 'Action failed'}`];
      return null;
    }
  }

  private _confirm(actionId: string, fn: () => void) {
    if (this.disabled) return;
    this._confirmTimer.confirm(actionId, fn);
  }

  // Single Prepare entry point. With no branch it prepares the slot's current
  // branch; with a branch it checks that branch out first (the warm
  // branch-switch path) — one surface instead of two competing pickers.
  private _prepare = () => {
    const branch = this._prepareBranch.trim();
    const switching = branch !== '' && branch !== (this._slot?.branch ?? '');
    this._confirm(
      'prepare',
      () =>
        void this._runSlotPrepare({
          ...(branch ? { branch } : {}),
          ...(this._prepareProfile ? { prepareProfile: this._prepareProfile } : {}),
          strictProfile: this._prepareStrictProfile,
          ...(switching ? { label: `Preparing ${this.slotId} for branch ${branch}` } : {}),
        }),
    );
  };
  private _release = (keepWarm: boolean) =>
    this._confirm(keepWarm ? 'release-warm' : 'release', () =>
      this._runAction(
        Methods.SLOT_RELEASE,
        { slotId: this.slotId, keepWarm },
        keepWarm ? 'release-warm' : 'release',
      ),
    );
  private _recycle = (forceReset = false) =>
    this._confirm(forceReset ? 'force-recycle' : 'recycle', () =>
      this._runAction(Methods.SLOT_RECYCLE, { slotId: this.slotId, forceReset }, 'recycle'),
    );
  private _refresh = (force = false) =>
    this._confirm(force ? 'refresh-force' : 'refresh', async () => {
      const result = await this._runAction<SlotRefreshResult>(
        Methods.SLOT_REFRESH,
        { slotId: this.slotId, mode: force ? 'force' : 'safe' },
        force ? 'refresh-force' : 'refresh',
      );
      if (result && !result.refreshed) {
        this._lastRefreshReason =
          result.reason === 'dirty' || result.reason === 'stale' ? result.reason : undefined;
      }
    });
  private _cleanup = () =>
    this._confirm('cleanup', () =>
      this._runAction(Methods.SLOT_CLEANUP, { slotId: this.slotId, reason: 'manual' }, 'cleanup'),
    );

  private async _runSlotPrepare(
    extra: {
      branch?: string;
      prepareProfile?: string;
      strictProfile?: boolean;
      label?: string;
    } = {},
  ): Promise<void> {
    if (this.disabled) return;
    const reqId = `prepare-${crypto.randomUUID()}`;
    this._output = [];
    this._prepareSteps = [];
    this._running = true;
    this._exitCode = null;
    this._requestId = reqId;
    this._activeActionId = 'prepare';
    this._lastRefreshReason = undefined;
    try {
      this._requireCurrentSlot();
      await runSlotPrepare({
        slotId: this.slotId,
        requestId: reqId,
        ...extra,
      });
      if (this._running) {
        this._running = false;
        this._exitCode = 0;
        this._activeActionId = '';
        void this._loadSlot();
      }
    } catch (err) {
      this._running = false;
      this._exitCode = 1;
      this._activeActionId = '';
      this._output = [`ERROR: ${err instanceof Error ? err.message : 'Action failed'}`];
    }
  }

  // ── Configured project.json slot_actions ──

  private _runConfiguredAction(actionId: string) {
    if (this.disabled) return;
    const action = this._slotActions.find((a) => a.id === actionId);
    if (!action || this._runningSlotActionIds.includes(actionId)) return;
    const exec = () => {
      void this._executeConfigured(action);
    };
    if (action.confirm) this._confirm(`slot-action:${actionId}`, exec);
    else exec();
  }

  private async _executeConfigured(action: SlotActionSummary) {
    this._runningSlotActionIds = [...this._runningSlotActionIds, action.id];
    // Clear stale refresh reason so the Force Refresh button doesn't linger
    // alongside an unrelated configured action's output. _runAction clears
    // this for built-in actions; configured actions take a separate path.
    this._lastRefreshReason = undefined;
    try {
      this._requireCurrentSlot();
      const result = await gateway.request<SlotActionRunResult>(
        Methods.SLOT_ACTION_RUN,
        { slotId: this.slotId, actionId: action.id },
        SLOT_OPERATION_TIMEOUT_MS,
      );
      if (action.mode === 'copy' && result.command) {
        await this._copyText(result.command);
        this._output = [`Copied: ${action.label}`];
        this._copyFeedback.show(action.id);
      }
      if (!result.ok) {
        this._output = [`ERROR: ${result.detail ?? `Slot action ${action.label} failed`}`];
      }
      const refresh = result.refresh ?? action.refresh;
      if (refresh.includes('fleet')) {
        await gateway.request(Methods.FLEET_REFRESH, {});
      }
      if (refresh.includes('fleet') || refresh.includes('slot')) {
        void this._loadSlot();
      }
    } catch (err) {
      this._output = [
        `ERROR: ${err instanceof Error ? err.message : `Slot action ${action.label} failed`}`,
      ];
    } finally {
      this._runningSlotActionIds = this._runningSlotActionIds.filter((id) => id !== action.id);
    }
  }

  private async _copyText(text: string) {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }

  private _showCleanup(): boolean {
    const slot = this._slot;
    if (!slot) return false;
    if (slot.lifecycle === 'ready' || slot.lifecycle === 'manual') {
      const r = slot.resourceRollup;
      return r === 'coherent' || r === 'partial' || r === 'stale';
    }
    if (slot.lifecycle === 'held') return slot.resourceRollup === 'stale';
    return false;
  }

  // Per-action visibility & reason. The lifecycle dictates which set of
  // operations make sense — a busy slot must not get Prepare/Refresh
  // (would interrupt the worker mid-flight), an idle slot must not get
  // Release (nothing to release). Returning `available: false` removes
  // the button entirely; `disabled` keeps it visible but greyed out so
  // the user can read the reason. The `_running` global guard is layered
  // on top in _isDisabled().
  private _actionAvailability(
    id: 'prepare' | 'release' | 'release-warm' | 'refresh' | 'recycle' | 'cleanup',
  ): { available: boolean; reason?: string } {
    const slot = this._slot;
    if (!slot) return { available: false, reason: 'Loading slot status...' };
    const lc = slot.lifecycle;
    const busy = lc === 'busy';
    const held = lc === 'held';
    const hasWork = !!slot.currentRunId || busy || held;
    const unavailable = (reason: string) => ({ available: false, reason });
    if (lc === 'disabled') return unavailable(slot.repoBlocker ?? 'Slot is disabled');
    // Status-file ghost: the slot no longer resolves in live pool JSONs, so any
    // lifecycle action would fail with SLOT_NOT_FOUND.
    if (slot.missingFromPool)
      return unavailable(
        'Slot is not in any live pool — refresh the fleet or re-add the project pack',
      );

    switch (id) {
      case 'prepare':
        if (busy)
          return {
            available: false,
            reason: 'Slot is working — release first to avoid interrupting the worker',
          };
        if (held)
          return {
            available: false,
            reason: `Slot is held in ${slot.phase ?? 'watch'} — release to free it first`,
          };
        return { available: true };

      case 'refresh':
        if (busy)
          return {
            available: false,
            reason: "Slot is working — refresh would discard worker's branch state",
          };
        if (held) return { available: false, reason: `Slot is held in ${slot.phase ?? 'watch'}` };
        return { available: true };

      case 'release':
      case 'release-warm':
        if (!hasWork)
          return { available: false, reason: 'Nothing to release — slot is already idle' };
        return { available: true };

      case 'recycle':
        if (lc === 'ready' && !hasWork)
          return { available: false, reason: 'Already idle — use Refresh or Prepare instead' };
        return { available: true };

      case 'cleanup':
        return this._showCleanup()
          ? { available: true }
          : { available: false, reason: 'No lingering resources to clean' };
    }
  }

  private _isDisabled(id: string): boolean {
    if (this.disabled || this._running || !isFleetCurrent()) return true;
    const a = this._actionAvailability(id as Parameters<typeof this._actionAvailability>[0]);
    return !a.available;
  }

  private _requireCurrentSlot(): void {
    if (!requireCurrentFleet().slots.some((row) => row.slot === this.slotId))
      throw new Error('The slot is no longer in the current fleet.');
  }

  private _btnClass(id: string, base = ''): string {
    return `sap-btn ${this._pendingConfirm === id ? 'confirming' : base}`.trim();
  }

  private _label(id: string, normal: string, pending: string): string {
    return this._pendingConfirm === id ? pending : normal;
  }

  private _renderStatusBanner() {
    const slot = this._slot;
    if (!slot) return html`<div class="sap-status sap-status-loading">Loading slot status...</div>`;
    const lc = slot.lifecycle;
    const phase = slot.phase ? ` (${slot.phase})` : '';
    const lcColor =
      lc === 'busy'
        ? colors.statusWarn
        : lc === 'held'
          ? colors.accent
          : lc === 'disabled'
            ? colors.textMuted
            : colors.statusOk;
    const branch = slot.branch ?? '';
    const project = slot.project ?? '';
    const machine = slot.machine ?? '';
    const runner = slot.runner ?? '';
    const hasRun = !!slot.currentRunId;

    return html`
      <div class="sap-status">
        <div class="sap-status-row">
          <span class="sap-status-label">Status</span>
          <span
            class="sap-status-pill"
            style="background:${lcColor}22; color:${lcColor}; border-color:${lcColor}55"
          >
            ${lc}${phase}
          </span>
          <span class="sap-status-meta">agent: ${slot.agent ?? '-'}</span>
          ${slot.warm ? html`<span class="sap-status-meta">warm</span>` : ''}
        </div>
        <div class="sap-status-row">
          <span class="sap-status-label">Slot</span>
          <span>${this.slotId}</span>
          ${machine ? html`<span class="sap-status-meta">${machine}</span>` : ''}
          ${project ? html`<span class="sap-status-meta">${project}</span>` : ''}
        </div>
        ${branch
          ? html`
              <div class="sap-status-row">
                <span class="sap-status-label">Branch</span>
                <span>${branch}</span>
              </div>
            `
          : ''}
        ${hasRun
          ? html`
              <div class="sap-status-row">
                <span class="sap-status-label">Run</span>
                <span>${slot.currentRunId?.slice(0, 8)}</span>
                ${slot.currentFlowType
                  ? html`<span class="sap-status-meta">${slot.currentFlowType}</span>`
                  : ''}
                ${runner
                  ? html`<span class="sap-status-meta"
                      >${runner}${slot.model ? `/${slot.model}` : ''}</span
                    >`
                  : ''}
                ${slot.currentTicketOrPr
                  ? html`<span class="sap-status-meta">${slot.currentTicketOrPr}</span>`
                  : ''}
              </div>
            `
          : ''}
      </div>
    `;
  }

  // Action catalog. Each entry pairs the button with a one-line "what it
  // does" so users don't need to ask. Order matters — listed top-to-bottom
  // in the modal.
  private _actionCatalog(): Array<{
    id: 'release' | 'release-warm' | 'refresh' | 'recycle' | 'cleanup';
    label: string;
    desc: string;
    style: '' | 'primary' | 'danger';
    confirmLabel: string;
    onClick: () => void;
  }> {
    return [
      {
        id: 'refresh',
        label: 'Refresh main',
        style: 'primary',
        desc: 'fetch latest main, then reset main to origin. No deps install. Idle slot ends up dispatch-ready on latest.',
        confirmLabel: 'Confirm Refresh?',
        onClick: () => this._refresh(false),
      },
      {
        id: 'release',
        label: 'Release',
        style: '',
        desc: 'Stop work, save artifacts, free the slot.',
        confirmLabel: 'Confirm Release?',
        onClick: () => this._release(false),
      },
      {
        id: 'release-warm',
        label: 'Release --keep-warm',
        style: '',
        desc: 'Release then auto re-prepare so the next dispatch starts warm.',
        confirmLabel: 'Confirm?',
        onClick: () => this._release(true),
      },
      {
        id: 'recycle',
        label: 'Recycle',
        style: 'danger',
        desc: 'Release + immediate re-prepare. Use to abort a stuck or wrong run.',
        confirmLabel: 'Confirm Recycle?',
        onClick: () => this._recycle(),
      },
      {
        id: 'cleanup',
        label: 'Clean up resources',
        style: '',
        desc: 'Shut down lingering simulator/dev-server/browser without recycling the slot.',
        confirmLabel: 'Confirm Clean up?',
        onClick: () => this._cleanup(),
      },
    ];
  }

  // Unified Prepare surface (ADR-037). One place to: pick the prepare profile
  // (e.g. mobile's "Full clean native rebuild" vs the default warm "Ensure JS
  // runtime"), optionally check out a different branch (the warm branch-switch
  // path), and fire Prepare. Replaces the old separate profile picker +
  // "Switch branch (warm)" form, which duplicated the same component and
  // fought over the same persisted prefs. Gated on prepare availability.
  private _renderPrepareSurface() {
    const availability = this._actionAvailability('prepare');
    if (!availability.available) {
      return html`
        <div class="sap-section-label">Prepare</div>
        <div class="sap-unavailable">
          <div class="sap-unavailable-row">${availability.reason}</div>
        </div>
      `;
    }
    const running = this._running && this._activeActionId === 'prepare';
    const confirming = this._pendingConfirm === 'prepare';
    const branch = this._prepareBranch.trim();
    const switching = branch !== '' && branch !== (this._slot?.branch ?? '');
    const prepareLabel = running
      ? 'Preparing…'
      : confirming
        ? 'Confirm Prepare?'
        : switching
          ? `Prepare on ${branch}`
          : 'Prepare';
    return html`
      <div class="sap-section-label">Prepare</div>
      <div class="sap-prepare-form">
        <slot-prepare-options
          .project=${this._slot?.project ?? ''}
          .prepareProfile=${this._prepareProfile}
          .strictProfile=${this._prepareStrictProfile}
          .runBranch=${this._prepareBranch}
          .slotBranch=${this._slot?.branch ?? ''}
          .slotHealth=${this._slot?.health ?? null}
          .disabled=${this.disabled || this._running}
          .showForce=${false}
          @prepare-options-change=${(event: CustomEvent<SlotPrepareOptionsChangeDetail>) => {
            this._prepareProfile = event.detail.prepareProfile;
            this._prepareStrictProfile = event.detail.strictProfile;
          }}
        ></slot-prepare-options>
        <input
          class="sap-prepare-input"
          .value=${this._prepareBranch}
          placeholder="branch (optional — keep current: ${this._slot?.branch ?? 'main'})"
          ?disabled=${this.disabled || this._running}
          @input=${(e: Event) => (this._prepareBranch = (e.target as HTMLInputElement).value)}
        />
        <button
          class="sap-btn ${confirming ? 'confirming' : ''} ${running ? 'running' : ''}"
          ?disabled=${this.disabled || this._running || !isFleetCurrent()}
          @click=${this._prepare}
        >
          ${prepareLabel}
        </button>
        ${switching && this._slot?.currentRunId
          ? html`<div class="sap-prepare-warn">
              ⚠ Slot is bound to run ${this._slot.currentRunId.slice(0, 8)} — switching changes its
              checked-out branch.
            </div>`
          : nothing}
        <div class="sap-action-desc">
          Runs the selected profile. Leave the branch empty to prepare the current branch; enter one
          to check it out first (dev server stays warm and hot-reloads).
        </div>
      </div>
    `;
  }

  // Structured prepare sub-steps (ADR-037). Renders the live `slot.prepare.step`
  // stream — profile resolution, each phase, fallback reasons — as a clean step
  // list instead of leaving the operator to read them out of the raw log.
  private _renderPrepareSteps() {
    if (this._prepareSteps.length === 0) return nothing;
    const lastIdx = this._prepareSteps.length - 1;
    return html`
      <div class="sap-steps">
        ${this._prepareSteps.map(
          (step, i) => html`
            <div class="sap-step ${this._running && i === lastIdx ? 'active' : ''}">
              <span class="sap-step-name">${step.name}</span>
              <span class="sap-step-detail">${step.detail}</span>
            </div>
          `,
        )}
      </div>
    `;
  }

  override render() {
    const headerActions = this._slotActions.filter((a) => a.placement.includes('slot-header'));
    const catalog = this._actionCatalog();
    const available = catalog.filter((a) => this._actionAvailability(a.id).available);
    const unavailable = catalog
      .map((a) => ({ ...a, reason: this._actionAvailability(a.id).reason ?? '' }))
      .filter((a) => a.reason);

    return html`
      <style>
        slot-actions-panel {
          display: block;
        }
        slot-actions-panel .sap-status {
          padding: ${spacing.sm} ${spacing.md};
          border-bottom: 1px solid #2a2a44;
          display: flex;
          flex-direction: column;
          gap: 4px;
          font-family: ${fonts.mono};
          font-size: ${fonts.sizeXs};
        }
        slot-actions-panel .sap-status-loading {
          color: ${colors.textMuted};
        }
        slot-actions-panel .sap-status-row {
          display: flex;
          gap: ${spacing.sm};
          align-items: center;
          flex-wrap: wrap;
        }
        slot-actions-panel .sap-status-label {
          color: ${colors.textMuted};
          width: 56px;
          text-transform: uppercase;
          font-size: 10px;
          letter-spacing: 0.04em;
        }
        slot-actions-panel .sap-status-pill {
          padding: 1px 8px;
          border-radius: ${radii.sm};
          border: 1px solid;
          text-transform: uppercase;
          font-weight: 600;
          font-size: 10px;
          letter-spacing: 0.04em;
        }
        slot-actions-panel .sap-status-meta {
          color: ${colors.textMuted};
          font-size: 11px;
        }
        slot-actions-panel .sap-section-label {
          padding: ${spacing.sm} ${spacing.md} 4px;
          color: ${colors.textMuted};
          font-family: ${fonts.mono};
          font-size: 10px;
          text-transform: uppercase;
          letter-spacing: 0.06em;
        }
        slot-actions-panel .sap-action-list {
          display: grid;
          grid-template-columns: minmax(180px, max-content) 1fr;
          gap: 6px ${spacing.md};
          padding: 4px ${spacing.md} ${spacing.sm};
          align-items: center;
        }
        slot-actions-panel .sap-action-desc {
          color: ${colors.textMuted};
          font-family: ${fonts.mono};
          font-size: ${fonts.sizeXs};
          line-height: 1.4;
        }
        slot-actions-panel .sap-unavailable {
          padding: 4px ${spacing.md} ${spacing.sm};
          display: flex;
          flex-direction: column;
          gap: 4px;
        }
        slot-actions-panel .sap-unavailable-row {
          color: ${colors.textMuted};
          font-family: ${fonts.mono};
          font-size: ${fonts.sizeXs};
          line-height: 1.4;
        }
        slot-actions-panel .sap-unavailable-row strong {
          color: ${colors.textPrimary}99;
          font-weight: 600;
          margin-right: 6px;
        }
        slot-actions-panel .sap-btn {
          background: ${colors.bgCard};
          color: ${colors.textPrimary};
          border: 1px solid #2a2a44;
          border-radius: ${radii.sm};
          padding: 6px 10px;
          font-family: ${fonts.mono};
          font-size: ${fonts.sizeXs};
          cursor: pointer;
          transition: background 0.1s;
          text-align: left;
          width: 100%;
        }
        slot-actions-panel .sap-btn:hover:not(:disabled) {
          background: ${colors.bgSurface};
          border-color: ${colors.accent}55;
        }
        slot-actions-panel .sap-btn:disabled {
          opacity: 0.4;
          cursor: not-allowed;
        }
        slot-actions-panel .sap-btn.primary {
          border-color: ${colors.accent}88;
          color: ${colors.accent};
        }
        slot-actions-panel .sap-btn.danger {
          border-color: ${colors.statusFail}66;
          color: ${colors.statusFail};
        }
        slot-actions-panel .sap-btn.confirming {
          background: ${colors.statusWarn}22;
          border-color: ${colors.statusWarn};
          color: ${colors.statusWarn};
        }
        slot-actions-panel .sap-btn.running {
          background: ${colors.accent}1a;
          border-color: ${colors.accent};
          color: ${colors.accent};
          animation: sap-btn-pulse 1.2s ease-in-out infinite;
        }
        @keyframes sap-btn-pulse {
          0%,
          100% {
            opacity: 1;
          }
          50% {
            opacity: 0.55;
          }
        }
        slot-actions-panel .sap-custom-row {
          display: flex;
          flex-wrap: wrap;
          gap: ${spacing.xs};
          padding: 4px ${spacing.md} ${spacing.sm};
        }
        slot-actions-panel .sap-custom-row .sap-btn {
          width: auto;
        }
        slot-actions-panel .sap-prepare-form {
          display: flex;
          flex-direction: column;
          gap: 6px;
          padding: 0 ${spacing.md} ${spacing.sm};
        }
        slot-actions-panel .sap-prepare-input {
          background: ${colors.bgCard};
          color: ${colors.textPrimary};
          border: 1px solid #2a2a44;
          border-radius: ${radii.sm};
          padding: 6px 8px;
          font-family: ${fonts.mono};
          font-size: ${fonts.sizeXs};
          width: 100%;
        }
        slot-actions-panel .sap-prepare-warn {
          color: ${colors.statusWarn};
          font-family: ${fonts.mono};
          font-size: ${fonts.sizeXs};
          line-height: 1.4;
        }
        slot-actions-panel .sap-steps {
          margin: ${spacing.sm} ${spacing.md} 0;
          display: flex;
          flex-direction: column;
          gap: 2px;
        }
        slot-actions-panel .sap-step {
          display: flex;
          gap: ${spacing.sm};
          align-items: baseline;
          font-family: ${fonts.mono};
          font-size: ${fonts.sizeXs};
          line-height: 1.4;
          padding: 2px 6px;
          border-left: 2px solid #2a2a44;
        }
        slot-actions-panel .sap-step.active {
          border-left-color: ${colors.accent};
          animation: sap-btn-pulse 1.2s ease-in-out infinite;
        }
        slot-actions-panel .sap-step-name {
          color: ${colors.accent};
          text-transform: uppercase;
          font-size: 10px;
          letter-spacing: 0.04em;
          flex: 0 0 auto;
          min-width: 64px;
        }
        slot-actions-panel .sap-step-detail {
          color: ${colors.textSecondary};
        }
        slot-actions-panel .sap-output {
          margin: ${spacing.sm} ${spacing.md};
          padding: ${spacing.sm};
          background: #000;
          color: ${colors.textPrimary};
          border-radius: ${radii.sm};
          font-family: ${fonts.mono};
          font-size: ${fonts.sizeXs};
          white-space: pre-wrap;
          max-height: 320px;
          overflow-y: auto;
          line-height: 1.4;
        }
        slot-actions-panel .sap-exit-badge {
          display: inline-block;
          margin-top: ${spacing.xs};
          padding: 2px 8px;
          border-radius: ${radii.sm};
          font-weight: 600;
          font-size: ${fonts.sizeXs};
        }
      </style>

      ${this._renderStatusBanner()} ${this._renderPrepareSurface()}
      ${available.length > 0
        ? html`
            <div class="sap-section-label">Available actions</div>
            <div class="sap-action-list">
              ${available.map((a) => {
                const isActive = this._running && this._activeActionId === a.id;
                const label = isActive ? `${a.label}…` : this._label(a.id, a.label, a.confirmLabel);
                return html`
                  <button
                    class="${this._btnClass(a.id, a.style)} ${isActive ? 'running' : ''}"
                    ?disabled=${this._isDisabled(a.id)}
                    @click=${a.onClick}
                  >
                    ${label}
                  </button>
                  <div class="sap-action-desc">${a.desc}</div>
                `;
              })}
            </div>
          `
        : nothing}
      ${unavailable.length > 0
        ? html`
            <div class="sap-section-label">Not available right now</div>
            <div class="sap-unavailable">
              ${unavailable.map(
                (a) => html`
                  <div class="sap-unavailable-row"><strong>${a.label}</strong>${a.reason}</div>
                `,
              )}
            </div>
          `
        : nothing}
      ${headerActions.length > 0
        ? html`
            <div class="sap-section-label">Project actions</div>
            <div class="sap-custom-row">
              ${headerActions.map(
                (action) => html`
                  <button
                    class=${`sap-btn ${this._copiedSlotActionId === action.id ? 'confirming' : (action.style ?? '')}`}
                    ?disabled=${this.disabled ||
                    !isFleetCurrent() ||
                    this._runningSlotActionIds.includes(action.id) ||
                    this._running}
                    title=${action.description ?? ''}
                    @click=${() => this._runConfiguredAction(action.id)}
                  >
                    ${this._copiedSlotActionId === action.id ? 'Copied!' : action.label}
                  </button>
                `,
              )}
            </div>
          `
        : nothing}
      ${!this.hideOutput && (this._running || this._output.length > 0)
        ? html`
            ${this._renderPrepareSteps()}
            <div class="sap-output">
              ${this._output.map((line) => html`<div>${line}</div>`)}
              ${this._running
                ? html`<div style="color:${colors.accent}">
                    ${this._output.length === 0 ? 'Starting...' : 'Running...'}
                  </div>`
                : nothing}
              ${!this._running && this._output.some((l) => l.includes('UNMERGED_WORK:'))
                ? html`
                    <button
                      class="sap-btn danger"
                      style="margin-top:8px"
                      ?disabled=${this.disabled || !isFleetCurrent()}
                      @click=${() => this._recycle(true)}
                    >
                      Force Reset
                    </button>
                  `
                : nothing}
              ${!this._running &&
              (this._lastRefreshReason === 'dirty' || this._lastRefreshReason === 'stale')
                ? html`
                    <button
                      class=${this._btnClass('refresh-force', 'danger')}
                      style="margin-top:8px"
                      title="Discard local changes and reset to default @ origin"
                      ?disabled=${this.disabled || !isFleetCurrent()}
                      @click=${() => this._refresh(true)}
                    >
                      ${this._label('refresh-force', 'Force Refresh', 'Confirm Force Refresh?')}
                    </button>
                  `
                : nothing}
              ${this._exitCode !== null
                ? html`
                    <div
                      class="sap-exit-badge"
                      style="background:${this._exitCode === 0
                        ? colors.statusOk + '22'
                        : colors.statusFail + '22'};
                     color:${this._exitCode === 0 ? colors.statusOk : colors.statusFail}"
                    >
                      Exit ${this._exitCode}
                    </div>
                  `
                : nothing}
            </div>
          `
        : nothing}
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'slot-actions-panel': SlotActionsPanel;
  }
}
