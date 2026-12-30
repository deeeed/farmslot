// <device-tools-drawer>: host and UI tools for one device. Only `screenshot` works without control.
import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  deepLinkAction,
  DEVICE_PERMISSION_SERVICES,
  type DeviceControlSession,
  type DeviceHostToolAction,
  DeviceMethods,
  type DeviceSlotBinding,
  deviceStreamBlock,
  type DeviceToolResult,
  type DeviceToolsHostResult,
  type DeviceUiToolAction,
  type FleetDevice,
  installBuildAction,
  isDeviceUnmanaged,
  locationAction,
  permissionAction,
  type ToolActionResult,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { colors } from '../../styles/theme-tokens.js';

import { deviceUiStyles } from './device-control.styles.js';
import { deviceControl } from './device-control-client.js';
import { deviceRefusal } from './device-refusals.js';
import {
  DEVICE_ORIENTATION_LABELS,
  type DeviceToolForm,
  EMPTY_TOOL_FORM,
} from './device-tools-model.js';

type AnyToolAction = DeviceUiToolAction | DeviceHostToolAction;

/** An install copies, hashes and installs a build; every other tool is a short command. */
const TOOL_TIMEOUT_MS = 60_000;
const HOST_TOOL_TIMEOUT_MS = 10 * 60_000;
const HOST_TOOLS: ReadonlySet<AnyToolAction['tool']> = new Set([
  'boot',
  'shutdown',
  'install-build',
]);

@customElement('device-tools-drawer')
export class DeviceToolsDrawer extends LitElement {
  @property({ attribute: false }) device?: FleetDevice;
  @property({ attribute: false }) binding?: DeviceSlotBinding;
  @property({ attribute: false }) session?: DeviceControlSession;
  @state() private _form: DeviceToolForm = EMPTY_TOOL_FORM;
  @state() private _busy: AnyToolAction['tool'] | '' = '';
  @state() private _result = '';
  @state() private _failed = false;
  @state() private _image: DeviceToolResult['image'];

  static styles = [
    deviceUiStyles,
    css`
      :host {
        display: block;
        overflow-y: auto;
        background: ${unsafeCSS(colors.bgSurface)};
        border-left: 1px solid var(--dc-border);
      }
      section {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: 9px 10px;
        border-bottom: 1px solid var(--dc-border);
      }
      h3 {
        margin: 0;
        font-size: inherit;
        font-weight: 600;
        color: ${unsafeCSS(colors.textSecondary)};
      }
      .row {
        display: grid;
        grid-auto-flow: column;
        grid-auto-columns: 1fr;
        gap: 5px;
      }
      p {
        margin: 0;
        line-height: 1.45;
        overflow-wrap: anywhere;
      }
      img {
        max-width: 100%;
        max-height: 220px;
        object-fit: contain;
      }
      a {
        color: ${unsafeCSS(colors.accentHover)};
      }
    `,
  ];

  protected override willUpdate(changed: Map<string, unknown>) {
    const previous = changed.get('device') as FleetDevice | undefined;
    if (previous && previous.id !== this.device?.id) {
      this._result = '';
      this._image = undefined;
    }
  }

  private async _runHost(action: AnyToolAction): Promise<DeviceToolResult> {
    const { device, session } = this;
    const result = await gateway.request<DeviceToolsHostResult>(
      DeviceMethods.hostTool,
      { controlId: session?.controlId ?? '', action },
      HOST_TOOL_TIMEOUT_MS,
    );
    if (device && result.session) deviceControl.refresh(device.id, result.session);
    return result;
  }

  private async _run(action: AnyToolAction) {
    const { binding, session } = this;
    if (!binding || this._busy) return;
    this._busy = action.tool;
    this._result = '';
    this._image = undefined;
    try {
      const result = HOST_TOOLS.has(action.tool)
        ? await this._runHost(action)
        : await gateway.request<DeviceToolResult>(
            DeviceMethods.uiTool,
            { ...binding, ...(session ? { controlId: session.controlId } : {}), action },
            TOOL_TIMEOUT_MS,
          );
      this._failed = !result.ok;
      this._result = result.detail ?? (result.ok ? 'Done.' : 'The tool failed.');
      this._image = result.image;
    } catch (error) {
      this._failed = true;
      this._result = deviceRefusal(error).message;
    } finally {
      this._busy = '';
    }
  }

  private _submit(result: ToolActionResult<AnyToolAction>) {
    if ('action' in result) {
      void this._run(result.action);
      return;
    }
    this._failed = true;
    this._result = result.problem;
  }

  private _button(label: string, action: () => void, tool: AnyToolAction['tool'], free = false) {
    return html`<button
      type="button"
      data-tool=${tool}
      ?disabled=${Boolean(this._busy) || (!free && !this.session)}
      @click=${action}
    >
      ${this._busy === tool ? 'Working…' : label}
    </button>`;
  }

  private _field(key: keyof DeviceToolForm, label: string, placeholder = label) {
    return html`<input
      aria-label=${label}
      placeholder=${placeholder}
      autocomplete="off"
      spellcheck="false"
      .value=${this._form[key]}
      @input=${(event: InputEvent) => {
        const input = event.currentTarget as HTMLInputElement;
        this._form = { ...this._form, [key]: input.value };
      }}
    />`;
  }

  private _select<K extends 'orientation' | 'permissionService'>(
    key: K,
    label: string,
    options: ReadonlyArray<readonly [string, string]>,
  ) {
    return html`<select
      aria-label=${label}
      .value=${this._form[key]}
      @change=${(event: Event) => {
        const select = event.currentTarget as HTMLSelectElement;
        this._form = { ...this._form, [key]: select.value };
      }}
    >
      ${options.map(
        ([value, text]) =>
          html`<option value=${value} ?selected=${this._form[key] === value}>${text}</option>`,
      )}
    </select>`;
  }

  private _renderPower() {
    const running = this.device?.running === true;
    return html`<section>
      <h3>Power and screen</h3>
      <div class="row">
        ${running
          ? this._button('Shut down', () => void this._run({ tool: 'shutdown' }), 'shutdown')
          : this._button('Boot', () => void this._run({ tool: 'boot' }), 'boot')}
        ${this._button('Shake', () => void this._run({ tool: 'shake' }), 'shake')}
        ${this._button(
          'Screenshot',
          () => void this._run({ tool: 'screenshot' }),
          'screenshot',
          this.device !== undefined && deviceStreamBlock(this.device) === null,
        )}
      </div>
      <div class="row">
        ${this._button(
          'Dark mode',
          () => void this._run({ tool: 'dark-mode', enabled: true }),
          'dark-mode',
        )}
        ${this._button(
          'Light mode',
          () => void this._run({ tool: 'dark-mode', enabled: false }),
          'dark-mode',
        )}
      </div>
      <div class="row">
        ${this._select('orientation', 'Orientation', Object.entries(DEVICE_ORIENTATION_LABELS))}
        ${this._button(
          'Rotate',
          () => void this._run({ tool: 'rotate', orientation: this._form.orientation }),
          'rotate',
        )}
      </div>
    </section>`;
  }

  private _renderForms() {
    const { device } = this;
    const mustPin = Boolean(device && (device.shared || isDeviceUnmanaged(device)));
    const permission = (op: 'grant' | 'revoke') =>
      this._submit(permissionAction(op, this._form.permissionService, this._form.permissionApp));
    return html`<section>
        <h3>Install build</h3>
        ${this._field('buildPath', 'Build path on the device machine')}
        ${this._field('buildSha256', mustPin ? 'SHA-256 (required)' : 'SHA-256 (optional)')}
        ${this._button(
          'Install',
          () =>
            this._submit(installBuildAction(this._form.buildPath, this._form.buildSha256, mustPin)),
          'install-build',
        )}
      </section>
      <section>
        <h3>Open a link</h3>
        ${this._field('deepLink', 'Deep link', 'myapp://home')}
        ${this._button(
          'Open',
          () => this._submit(deepLinkAction(this._form.deepLink)),
          'deep-link',
        )}
      </section>
      <section>
        <h3>Permissions</h3>
        ${this._field('permissionApp', 'App id', 'com.example.app')}
        ${this._select(
          'permissionService',
          'Permission',
          DEVICE_PERMISSION_SERVICES.map((service) => [service, service] as const),
        )}
        <div class="row">
          ${this._button('Grant', () => permission('grant'), 'permissions')}
          ${this._button('Revoke', () => permission('revoke'), 'permissions')}
        </div>
      </section>
      <section>
        <h3>Location</h3>
        <div class="row">
          ${this._field('latitude', 'Latitude')} ${this._field('longitude', 'Longitude')}
        </div>
        ${this._button(
          'Set location',
          () => this._submit(locationAction(this._form.latitude, this._form.longitude)),
          'mock-location',
        )}
      </section>`;
  }

  render() {
    const image = this._image && `data:image/png;base64,${this._image.data}`;
    return html`<section>
        <h3>Device tools</h3>
        ${this.session
          ? nothing
          : html`<p class="muted">Take control to use these. Screenshot works without it.</p>`}
        <p
          role="status"
          class=${this._failed ? 'problem' : 'muted'}
          data-testid="device-tool-result"
        >
          ${this._busy ? 'Working…' : this._result || nothing}
        </p>
        ${image
          ? html`<img src=${image} alt="Device screenshot" />
              <a href=${image} download=${`device-${Date.now()}.png`}
                >Save PNG (${this._image?.width}×${this._image?.height})</a
              >`
          : nothing}
      </section>
      ${this._renderPower()}${this._renderForms()}`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'device-tools-drawer': DeviceToolsDrawer;
  }
}
