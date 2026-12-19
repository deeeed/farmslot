// <session-device-pane>: the shared device panel bound to a session's device lease.
import { css, html, LitElement } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import { DEVICE_TOOLS_FIELD, type WorkbenchLeaseSummary } from '@farmslot/protocol';

import './device-control-panel.js';

import { viewBinding, ViewStateBindings } from '../../utils/view-state.js';

import { deviceUiStyles } from './device-control.styles.js';
import { FleetDeviceController } from './fleet-device-query.js';

@customElement('session-device-pane')
export class SessionDevicePane extends LitElement {
  @property({ attribute: false }) lease?: WorkbenchLeaseSummary;
  @state() private _tools: '0' | '1' = '0';

  private readonly _fleet = new FleetDeviceController(this);

  static styles = [
    deviceUiStyles,
    css`
      :host {
        display: flex;
        flex: 1;
        flex-direction: column;
        min-height: 420px;
        border: 1px solid var(--dc-border);
      }
      p {
        margin: 0;
        padding: 10px;
        line-height: 1.5;
      }
    `,
  ];

  readonly viewBindings = new ViewStateBindings(this, [
    viewBinding(
      DEVICE_TOOLS_FIELD,
      () => this._tools,
      (value) => (this._tools = value),
    ),
  ]);

  render() {
    const { lease } = this;
    const device = this._fleet.devices.find(
      (candidate) => candidate.shared?.physicalId === lease?.claimId,
    );
    if (!device)
      return html`<p class="muted" data-testid="session-device-missing">
        ${this._fleet.state.error
          ? this._fleet.state.error.message
          : this._fleet.state.data
            ? `${lease?.label ?? 'The device'} is not in the device inventory right now.`
            : 'Loading the device…'}
      </p>`;
    return html`${lease?.role === 'waiter'
        ? html`<p class="muted" data-testid="session-device-queued">
            This session waits for the device (queue #${lease.position ?? 1}).
          </p>`
        : ''}
      <device-control-panel
        .device=${device}
        .toolsOpen=${this._tools === '1'}
        @device-tools-toggle=${() => (this._tools = this._tools === '1' ? '0' : '1')}
        @device-cleaned=${this._fleet.reread}
      ></device-control-panel>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'session-device-pane': SessionDevicePane;
  }
}
