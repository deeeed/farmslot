// <device-control-panel>: live picture, control session, input and tools of one device. The hub,
// the session inspector and the floating window all mount this same element (ADR-081 §5.2).
import { html, LitElement, nothing, type PropertyValues } from 'lit';
import { customElement, property, query, state } from 'lit/decorators.js';

import {
  deviceBinding,
  deviceControlBlock,
  deviceInputBlock,
  type DeviceInputEvent,
  deviceLeaseBadge,
  deviceNeedsTakeOverConsent,
  type DeviceSlotBinding,
  deviceStreamBlock,
  type FleetDevice,
  isDeviceQuarantined,
  isDeviceUnmanaged,
  pointerToVideoFraction,
  UNMANAGED_DEVICE_NOTICE,
} from '@farmslot/protocol';

import '../stream-feed/stream-feed.js';
import './device-quarantine-notice.js';
import './device-tools-drawer.js';

import type { PaintedFrame } from '../stream-feed/painted-frame.js';
import type { StreamFeed } from '../stream-feed/stream-feed.js';

import { deviceControlPanelStyles, deviceUiStyles } from './device-control.styles.js';
import { deviceControl, type DeviceControlState } from './device-control-client.js';
import {
  DeviceGestures,
  DeviceInputPump,
  deviceKeyEvent,
  type VideoFraction,
  wheelPixels,
} from './device-input.js';
import {
  type DeviceHud,
  renderBoot,
  renderDeviceFoot,
  renderTakeControlDialog,
} from './device-panel-parts.js';
import { devicePip } from './device-pip-store.js';
import { deviceRefusal, refusalEndsControl } from './device-refusals.js';
import { FocusStreamController } from './focus-stream-slot.js';
import { untrustedPictureKey, UntrustedReasonProbe } from './untrusted-reason.js';

const HUD_INTERVAL_MS = 500;

@customElement('device-control-panel')
export class DeviceControlPanel extends LitElement {
  @property({ attribute: false }) device?: FleetDevice;
  /** Slot context of the stream and of a takeover; the lease holder's slot when empty. */
  @property() slotId = '';
  @property() resourceId = '';
  @property() tier: 'auto' | '15' | '60' = 'auto';
  @property({ type: Boolean }) toolsOpen = false;
  /** Set by `<device-pip>` on the panel it hosts. */
  @property({ type: Boolean }) floating = false;

  @state() private _hud: DeviceHud | null = null;
  @state() private _inputNotice = '';
  @query('stream-feed') private _feed?: StreamFeed | null;
  @query('.stage') private _stage?: HTMLElement | null;
  @query('dialog') private _dialog?: HTMLDialogElement | null;

  static styles = [deviceUiStyles, deviceControlPanelStyles];

  private readonly _focusStream = new FocusStreamController(this);
  private _gestures = new DeviceGestures();
  private _lastFrame: PaintedFrame | null = null;
  private _inputMs: number | null = null;
  private _attachedId = '';
  private _detach?: () => void;
  private _stopPip?: () => void;
  private _hudTimer?: ReturnType<typeof setInterval>;
  private readonly _pump = new DeviceInputPump(
    (event) => this._send(event),
    (error) => this._refused(error),
  );
  private readonly _untrusted = new UntrustedReasonProbe((error) => this._refused(error));

  connectedCallback() {
    super.connectedCallback();
    this._stopPip = devicePip.subscribe(() => this.requestUpdate());
    window.addEventListener('blur', this._liftAll);
    document.addEventListener('visibilitychange', this._visibilityChanged);
    this._hudTimer = setInterval(() => this._readHud(), HUD_INTERVAL_MS);
    this._attach();
  }

  disconnectedCallback() {
    this._liftAll();
    super.disconnectedCallback();
    this._stopPip?.();
    window.removeEventListener('blur', this._liftAll);
    document.removeEventListener('visibilitychange', this._visibilityChanged);
    clearInterval(this._hudTimer);
    this._detach?.();
    this._untrusted.clear();
    this._detach = undefined;
    this._attachedId = '';
  }

  protected override willUpdate(changed: PropertyValues<this>) {
    if (changed.has('device')) this._attach();
    this._focusStream.want(this._streams && this._wantsFocus);
  }

  private _attach() {
    const id = this.device?.id ?? '';
    if (id === this._attachedId || !this.isConnected) return;
    this._liftAll();
    this._detach?.();
    this._untrusted.clear();
    this._attachedId = id;
    this._gestures = new DeviceGestures(this.device?.platform === 'ios' ? 1 : 10);
    this._lastFrame = null;
    this._inputMs = null;
    this._inputNotice = '';
    this._detach = id ? deviceControl.attach(id, this._controlChanged) : undefined;
  }

  private readonly _controlChanged = () => {
    if (!this._control.session) {
      this._pump.clear();
      this._gestures.cancelAll();
      this._inputNotice = '';
    }
    this._askWhyUntrusted();
    this.requestUpdate();
  };

  private get _control(): DeviceControlState {
    return deviceControl.state(this._attachedId);
  }

  private get _binding(): DeviceSlotBinding | null {
    const target = this._control.session?.target;
    if (target) return { slotId: target.slotId, resourceId: target.resourceId };
    if (this.slotId) return { slotId: this.slotId, resourceId: this.resourceId };
    return this.device ? deviceBinding(this.device) : null;
  }

  private get _elsewhere(): boolean {
    return !this.floating && devicePip.deviceId !== '' && devicePip.deviceId === this.device?.id;
  }

  private get _streams(): boolean {
    const device = this.device;
    return Boolean(
      device &&
      !this._elsewhere &&
      !isDeviceQuarantined(device) &&
      deviceStreamBlock(device) === null,
    );
  }

  /** `auto` gives the encoder a rest while nobody can see the tab. */
  private get _wantsFocus(): boolean {
    return this.tier === '60' || (this.tier === 'auto' && !document.hidden);
  }

  private readonly _visibilityChanged = () => {
    if (document.hidden) this._liftAll();
    this.requestUpdate();
  };

  private _readHud() {
    const feed = this._feed;
    this._hud = feed
      ? {
          stats: feed.streamStats,
          frameAgeMs: feed.paintedAt ? performance.now() - feed.paintedAt : null,
          inputMs: this._inputMs,
        }
      : null;
  }

  // ─── Input ───

  private async _send(event: DeviceInputEvent) {
    const frame = this._feed?.paintedFrame ?? this._lastFrame;
    if (!frame) return;
    const startedAt = performance.now();
    await deviceControl.input(this._attachedId, event, frame);
    this._inputMs = performance.now() - startedAt;
    this._inputNotice = '';
  }

  private _refused(error: unknown) {
    const refusal = deviceRefusal(error);
    if (refusalEndsControl(refusal.code)) {
      deviceControl.end(this._attachedId, refusal.message);
      return;
    }
    this._inputNotice = refusal.message;
    this._liftAll();
  }

  /** A new capture, geometry or trust level: whatever was pressed is no longer where it was. */
  private readonly _paintedChanged = () => {
    this._liftAll();
    const painted = this._feed?.paintedFrame;
    if (painted?.geometryTrusted && this._lastFrame?.geometryTrusted === false)
      this._inputNotice = '';
    this._lastFrame = painted ?? this._lastFrame;
    this._askWhyUntrusted();
    this.requestUpdate();
  };

  /**
   * Only the node knows why it cannot trust the picture, and says so when it refuses input. The
   * panel sends none while the picture is untrusted, so it asks with a cancel: no finger is down,
   * so that does nothing even if the picture became trusted meanwhile.
   */
  private _askWhyUntrusted() {
    const { phase, session } = this._control;
    const deviceId = this._attachedId;
    const frame = this._feed?.paintedFrame;
    const ready = phase === 'held' && session?.inputCapability === 'ready';
    if (!ready || !frame || frame.geometryTrusted) return this._untrusted.clear();
    this._untrusted.ask(untrustedPictureKey(session, frame), () =>
      deviceControl.input(
        deviceId,
        { type: 'touch', phase: 'cancel', pointerId: 0, u: 0, v: 0 },
        frame,
      ),
    );
  }

  private readonly _liftAll = () => {
    for (const event of this._gestures.cancelAll()) this._pump.push(event);
  };

  private get _canInput(): boolean {
    const { phase, session } = this._control;
    const painted = this._feed?.paintedFrame ?? null;
    return phase === 'held' && session !== undefined && deviceInputBlock(session, painted) === null;
  }

  private _fraction(event: MouseEvent): VideoFraction | null {
    const frame = this._feed?.paintedFrame;
    const box = this._feed?.pictureBox;
    if (!frame || !box) return null;
    return pointerToVideoFraction({
      clientX: event.clientX,
      clientY: event.clientY,
      box,
      videoWidth: frame.width,
      videoHeight: frame.height,
    });
  }

  private _push(event: DeviceInputEvent | null) {
    if (event) this._pump.push(event);
  }

  private readonly _pointerDown = (event: PointerEvent) => {
    if (!this._canInput || event.button !== 0) return;
    const touch = this._gestures.down(event.pointerId, this._fraction(event));
    if (!touch) return;
    this._stage?.setPointerCapture(event.pointerId);
    this._push(touch);
  };

  private readonly _pointerMove = (event: PointerEvent) => {
    this._push(this._gestures.move(event.pointerId, this._fraction(event)));
  };

  private readonly _pointerUp = (event: PointerEvent) => {
    this._push(this._gestures.up(event.pointerId, this._fraction(event)));
  };

  private readonly _wheel = (event: WheelEvent) => {
    if (!this._canInput) return;
    const at = this._fraction(event);
    if (!at) return;
    event.preventDefault();
    const { dx, dy } = wheelPixels(event, this._stage?.clientHeight ?? 0);
    this._push({ type: 'scroll', ...at, dx, dy });
  };

  private readonly _keyDown = (event: KeyboardEvent) => {
    const input = this._canInput ? deviceKeyEvent(event) : null;
    if (!input) return;
    event.preventDefault();
    event.stopPropagation();
    this._push(input);
  };

  private readonly _paste = (event: ClipboardEvent) => {
    const text = event.clipboardData?.getData('text/plain') ?? '';
    if (!text || !this._canInput) return;
    event.preventDefault();
    this._push({ type: 'text', text });
  };

  // ─── Render ───

  private _renderControlButton(device: FleetDevice) {
    const { phase } = this._control;
    if (phase === 'held' || phase === 'releasing')
      return html`<button
        type="button"
        class="ok"
        data-testid="device-release"
        ?disabled=${phase === 'releasing'}
        @click=${() => {
          this._liftAll();
          void deviceControl.release(device.id);
        }}
      >
        ${phase === 'releasing' ? 'Releasing…' : 'Release control'}
      </button>`;
    const blocked = deviceControlBlock(device);
    return html`<button
      type="button"
      class="primary"
      data-testid="device-take-control"
      title=${blocked ?? (this._asks(device) ? 'Pauses the run that holds the device' : '')}
      ?disabled=${phase === 'taking' || blocked !== null}
      @click=${() =>
        this._asks(device)
          ? this._dialog?.showModal()
          : this._takeControl(device, 'Manual check from Command Center', false)}
    >
      ${phase !== 'taking'
        ? 'Take control'
        : this._asks(device)
          ? 'Pausing the run…'
          : 'Taking control…'}
    </button>`;
  }

  private _renderBar(device: FleetDevice) {
    const badge = deviceLeaseBadge(device);
    const held = Boolean(this._control.session);
    const waiters = device.lease?.waiters ?? 0;
    return html`<div class="bar ${held ? 'held' : ''}">
      <strong>${device.name}</strong>
      <span class="pill" data-tone=${held ? 'human' : badge.tone} data-testid="device-lease"
        >${held ? 'you control it' : badge.text}</span
      >
      ${waiters > 0 ? html`<span class="pill">${waiters} waiting</span>` : nothing}
      <span class="spacer"></span>
      ${this._renderControlButton(device)}
      ${this.floating || this._elsewhere
        ? nothing
        : html`<button
            type="button"
            data-testid="device-float"
            @click=${() => void devicePip.open(device.id)}
          >
            Float
          </button>`}
      <button
        type="button"
        data-testid="device-tools-toggle"
        aria-pressed=${this.toolsOpen ? 'true' : 'false'}
        @click=${() => this.dispatchEvent(new CustomEvent('device-tools-toggle'))}
      >
        Tools
      </button>
    </div>`;
  }

  private _renderMessage(device: FleetDevice) {
    const { session, notice, quiescedRunId } = this._control;
    const painted = this._feed?.paintedFrame ?? null;
    const paused = quiescedRunId
      ? 'The run that used it is paused. Its proofs on this device need a full replay.'
      : '';
    const unverified =
      session?.inputCapability === 'unverified'
        ? (session.inputDetail ?? 'Input could not be verified on this device.')
        : '';
    // The node's own answer says more than the block it explains.
    const explained = painted?.geometryTrusted === false && this._inputNotice !== '';
    const lines = [
      isDeviceUnmanaged(device) ? UNMANAGED_DEVICE_NOTICE : '',
      notice,
      session && this._streams && !explained ? deviceInputBlock(session, painted) : '',
      unverified,
      this._inputNotice,
      session ? paused : deviceControlBlock(device),
    ].filter(Boolean);
    return lines.length === 0
      ? nothing
      : html`<p class="message" role="status" data-testid="device-message">
          ${lines.map((line) => html`<span>${line} </span>`)}
        </p>`;
  }

  private _renderPicture(device: FleetDevice) {
    if (isDeviceQuarantined(device))
      return html`<device-quarantine-notice .device=${device}></device-quarantine-notice>`;
    if (this._elsewhere)
      return html`<div class="empty">
        Shown in the floating window.<br />
        <button type="button" data-testid="device-dock" @click=${() => devicePip.close()}>
          Dock it here
        </button>
      </div>`;
    const blocked = deviceStreamBlock(device);
    const binding = this._binding;
    if (blocked || !binding)
      return html`<div class="empty" data-testid="device-no-picture">
        ${blocked} ${renderBoot(device, binding, this._control)}
      </div>`;
    return html`<stream-feed
      chromeless
      .slotId=${binding.slotId}
      .resourceId=${binding.resourceId}
      .platform=${device.platform}
      .tier=${this._focusStream.granted ? 'focus' : 'grid'}
      @stream-painted-change=${this._paintedChanged}
    ></stream-feed>`;
  }

  render() {
    const device = this.device;
    if (!device) return html`<div class="empty">Device not found.</div>`;
    const canInput = this._canInput;
    return html`<div class="frame">
      <div class="main">
        ${this._renderBar(device)} ${this._renderMessage(device)}
        <div
          class="stage"
          data-testid="device-stage"
          data-input=${canInput ? 'on' : 'off'}
          tabindex=${canInput ? '0' : '-1'}
          role="group"
          aria-label=${`Screen of ${device.name}`}
          @pointerdown=${this._pointerDown}
          @pointermove=${this._pointerMove}
          @pointerup=${this._pointerUp}
          @pointercancel=${this._liftAll}
          @contextmenu=${(event: MouseEvent) => {
            if (canInput) event.preventDefault();
          }}
          @wheel=${this._wheel}
          @keydown=${this._keyDown}
          @paste=${this._paste}
        >
          ${this._renderPicture(device)}
        </div>
        ${renderDeviceFoot(
          device.platform,
          this._hud,
          { held: Boolean(this._control.session), canInput },
          (key) => this._push({ type: 'key', key }),
        )}
      </div>
      ${this.toolsOpen
        ? html`<device-tools-drawer
            .device=${device}
            .binding=${this._binding ?? undefined}
            .session=${this._control.session}
          ></device-tools-drawer>`
        : nothing}
      <dialog aria-labelledby="take-control-title">
        ${renderTakeControlDialog(
          device,
          (reason) => this._takeControl(device, reason, true),
          () => this._dialog?.close(),
        )}
      </dialog>
    </div>`;
  }

  /** Whether a run could be stopped, so the person has to agree first. */
  private _asks(device: FleetDevice): boolean {
    return this._control.inUse === true || deviceNeedsTakeOverConsent(device);
  }

  private _takeControl(device: FleetDevice, reason: string, consent: boolean) {
    const binding = this._binding;
    this._dialog?.close();
    if (binding) void deviceControl.take(device, binding, reason, consent);
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'device-control-panel': DeviceControlPanel;
  }
}
