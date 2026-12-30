// <device-hub>: the `#devices` fleet hub (ADR-081 §5). Grid wall or one focused device panel.
import { html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  DEVICE_FOCUS_FIELD,
  DEVICE_MODE_FIELD,
  DEVICE_TIER_FIELD,
  DEVICE_TOOLS_FIELD,
  deviceStreamBlock,
  type FleetDevice,
  focusedDevice,
  viewChoiceField,
  viewListField,
} from '@farmslot/protocol';

import '../device-control/device-control-panel.js';
import './device-stream-picker.js';

import { type AppState, getState, subscribe, updateGlobalFilters } from '../../state.js';
import { viewBinding, ViewStateBindings } from '../../utils/view-state.js';
import { deviceUiStyles } from '../device-control/device-control.styles.js';
import { devicePip } from '../device-control/device-pip-store.js';
import { FleetDeviceController } from '../device-control/fleet-device-query.js';

import { deviceHubStyles } from './device-hub.styles.js';
import {
  closePane,
  DEVICE_LAYOUTS,
  type DeviceLayout,
  machineGroups,
  pauseAllPanes,
  pausePane,
  startPane,
  streamAllPanes,
  wallIsFull,
  type WallPanes,
  wallTiles,
} from './device-hub-model.js';
import { renderDeviceHubRail } from './device-hub-rail.js';
import { renderDeviceHubWall } from './device-hub-wall.js';

@customElement('device-hub')
export class DeviceHub extends LitElement {
  @state() private _mode: 'grid' | 'focus' = 'grid';
  @state() private _focus = '';
  @state() private _tools: '0' | '1' = '0';
  @state() private _tier: 'auto' | '15' | '60' = 'auto';
  @state() private _layout: DeviceLayout = 'auto';
  @state() private _panes: readonly string[] = [];
  @state() private _paused: readonly string[] = [];
  @state() private _filters: AppState['globalFilters'] = getState().globalFilters;

  static styles = [deviceUiStyles, deviceHubStyles];

  private readonly _fleet = new FleetDeviceController(this);
  private _stopState?: () => void;
  private _stopPip?: () => void;

  readonly viewBindings = new ViewStateBindings(this, [
    viewBinding(
      DEVICE_MODE_FIELD,
      () => this._mode,
      (value) => (this._mode = value),
    ),
    viewBinding(
      DEVICE_FOCUS_FIELD,
      () => this._focus,
      (value) => (this._focus = value),
    ),
    viewBinding(
      DEVICE_TOOLS_FIELD,
      () => this._tools,
      (value) => (this._tools = value),
    ),
    viewBinding(
      DEVICE_TIER_FIELD,
      () => this._tier,
      (value) => (this._tier = value),
    ),
    viewBinding(
      viewChoiceField<DeviceLayout>('deviceLayout', 'auto', DEVICE_LAYOUTS),
      () => this._layout,
      (value) => (this._layout = value),
    ),
    viewBinding(
      viewListField('devicePanes'),
      () => this._panes,
      (value) => (this._panes = value),
    ),
    viewBinding(
      viewListField('pausedDevicePanes'),
      () => this._paused,
      (value) => (this._paused = value),
    ),
  ]);

  connectedCallback() {
    super.connectedCallback();
    this._filters = getState().globalFilters;
    this._stopState = subscribe((state) => {
      this._filters = state.globalFilters;
    });
    this._stopPip = devicePip.subscribe(() => this.requestUpdate());
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this._stopState?.();
    this._stopPip?.();
  }

  /** The shell's project and machine filters; a device belongs to the projects of its slots. */
  private _visibleDevices(): FleetDevice[] {
    const { projects, machines } = this._filters;
    const projectSlots = new Set(
      (getState().fleet?.slots ?? [])
        .filter((slot) => projects.includes(slot.project))
        .map((slot) => slot.slot),
    );
    return this._fleet.devices.filter(
      (device) =>
        (machines.length === 0 || machines.includes(device.machine)) &&
        (projects.length === 0 || device.slots.some((slot) => projectSlots.has(slot.slotId))),
    );
  }

  private _setPanes({ panes, paused }: WallPanes) {
    this._panes = panes;
    this._paused = paused;
  }

  private get _wall(): WallPanes {
    return { panes: this._panes, paused: this._paused };
  }

  private readonly _open = (device: FleetDevice) => {
    this._focus = device.id;
    this._mode = 'focus';
  };

  /** The link names the device it opened: each client may have other filters to pick one by. */
  private _setMode(mode: 'grid' | 'focus', focused: FleetDevice | undefined) {
    this._mode = mode;
    if (mode === 'focus' && focused) this._focus = focused.id;
  }

  private _renderToolbar(devices: readonly FleetDevice[], focused: FleetDevice | undefined) {
    const mode = (value: 'grid' | 'focus', label: string) =>
      html`<button
        type="button"
        data-testid=${`device-mode-${value}`}
        aria-pressed=${this._mode === value ? 'true' : 'false'}
        @click=${() => this._setMode(value, focused)}
      >
        ${label}
      </button>`;
    return html`<div class="toolbar">
      ${mode('grid', 'Grid 15 FPS')} ${mode('focus', 'Focus 60 FPS')}
      <span class="spacer"></span>
      ${this._mode === 'grid'
        ? html`<device-stream-picker
              .devices=${this._fleet.devices}
              .filters=${this._filters}
              .disabled=${wallIsFull(this._wall)}
              @stream-picked=${(event: CustomEvent<string>) =>
                this._setPanes(startPane(this._wall, event.detail))}
            ></device-stream-picker>
            <button
              type="button"
              data-testid="device-stream-all"
              @click=${() => this._setPanes(streamAllPanes(this._wall, devices))}
            >
              Stream all
            </button>
            <button
              type="button"
              ?disabled=${this._panes.length === this._paused.length}
              @click=${() => this._setPanes(pauseAllPanes(this._wall))}
            >
              Pause all
            </button>
            <label
              >Layout
              <select
                @change=${(event: Event) => {
                  const { value } = event.currentTarget as HTMLSelectElement;
                  this._layout = DEVICE_LAYOUTS.find((layout) => layout === value) ?? 'auto';
                }}
              >
                ${DEVICE_LAYOUTS.map(
                  (layout) =>
                    html`<option value=${layout} ?selected=${this._layout === layout}>
                      ${layout}
                    </option>`,
                )}
              </select>
            </label>`
        : focused && deviceStreamBlock(focused) !== null
          ? nothing
          : html`<label
              >Quality
              <select
                @change=${(event: Event) => {
                  const { value } = event.currentTarget as HTMLSelectElement;
                  this._tier = value === '15' || value === '60' ? value : 'auto';
                }}
              >
                ${(
                  [
                    ['auto', 'Auto'],
                    ['15', '15 FPS'],
                    ['60', '60 FPS'],
                  ] as const
                ).map(
                  ([value, label]) =>
                    html`<option value=${value} ?selected=${this._tier === value}>
                      ${label}
                    </option>`,
                )}
              </select>
            </label>`}
    </div>`;
  }

  private _renderFocus(device: FleetDevice | undefined) {
    if (!device) {
      const loading = this._fleet.state.status === 'loading' && !this._fleet.state.data;
      return html`<p class="empty" data-testid="device-focus-missing">
        ${loading
          ? 'Loading devices…'
          : this._focus
            ? `${this._focus} is not in the device inventory.`
            : 'No device to show.'}
      </p>`;
    }
    return html`<device-control-panel
      .device=${device}
      .tier=${this._tier}
      .toolsOpen=${this._tools === '1'}
      @device-tools-toggle=${() => (this._tools = this._tools === '1' ? '0' : '1')}
    ></device-control-panel>`;
  }

  render() {
    const { state } = this._fleet;
    const devices = this._visibleDevices();
    const machines = state.data?.machines ?? [];
    // A link names its device whatever the filters hide.
    const focused = focusedDevice(this._focus ? this._fleet.devices : devices, this._focus);
    return html`${renderDeviceHubRail({
        machines,
        selectedMachines: this._filters.machines,
        groups: machineGroups(machines, devices, this._filters.machines),
        focusedId: this._mode === 'focus' ? (focused?.id ?? '') : this._focus,
        loading: state.status === 'loading',
        error: state.error?.message ?? '',
        onMachines: (selected) => updateGlobalFilters({ ...this._filters, machines: selected }),
        onFocus: this._open,
        onRefresh: this._fleet.reread,
      })}
      <main class="main" @device-cleaned=${this._fleet.reread}>
        ${this._renderToolbar(devices, focused)}
        ${this._mode === 'focus'
          ? this._renderFocus(focused)
          : renderDeviceHubWall({
              tiles: wallTiles(this._wall, devices, this._layout),
              layout: this._layout,
              full: wallIsFull(this._wall),
              floatingId: devicePip.deviceId,
              onStart: (key) => this._setPanes(startPane(this._wall, key)),
              onPause: (key) => this._setPanes(pausePane(this._wall, key)),
              onClose: (key) => this._setPanes(closePane(this._wall, key)),
              onFocus: this._open,
            })}
      </main>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'device-hub': DeviceHub;
  }
}
