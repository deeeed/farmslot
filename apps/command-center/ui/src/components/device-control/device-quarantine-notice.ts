// <device-quarantine-notice>: why a device is quarantined and the one way back into service.
import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  DeviceMethods,
  type FleetDevice,
  type RuntimeCapabilityRetryCleanResult,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { colors } from '../../styles/theme-tokens.js';

import { deviceUiStyles } from './device-control.styles.js';
import { deviceRefusal } from './device-refusals.js';

/** Uninstalls, reboots and health checks can take minutes; the gateway owns the limit. */
const CLEAN_OPTIONS = { timeout: null };

@customElement('device-quarantine-notice')
export class DeviceQuarantineNotice extends LitElement {
  @property({ attribute: false }) device?: FleetDevice;
  @state() private _cleaning = false;
  @state() private _outcome = '';

  static styles = [
    deviceUiStyles,
    css`
      :host {
        display: block;
        margin: auto;
        max-width: 380px;
        padding: 12px;
        line-height: 1.5;
        text-align: center;
      }
      p {
        margin: 0 0 8px;
        overflow-wrap: anywhere;
      }
      [role='status'] {
        margin: 10px 0 0;
        color: ${unsafeCSS(colors.statusWarn)};
      }
    `,
  ];

  private async _clean() {
    const physicalId = this.device?.shared?.physicalId;
    const slotId = this.device?.slots[0]?.slotId;
    if (!physicalId || !slotId || this._cleaning) return;
    this._cleaning = true;
    this._outcome = '';
    try {
      const result = await gateway.request<RuntimeCapabilityRetryCleanResult>(
        DeviceMethods.retryClean,
        { slotId, physicalId },
        CLEAN_OPTIONS,
      );
      this._outcome =
        result.outcome === 'clean'
          ? 'Clean. The device is back in service.'
          : `Still quarantined${result.reason ? `: ${result.reason}` : '.'}`;
      this.dispatchEvent(new CustomEvent('device-cleaned', { bubbles: true, composed: true }));
    } catch (error) {
      this._outcome = `The cleanup did not finish: ${deviceRefusal(error).message}`;
    } finally {
      this._cleaning = false;
    }
  }

  render() {
    const lease = this.device?.lease;
    const canClean = Boolean(this.device?.shared && this.device.slots.length);
    return html`<p class="problem">
        <strong>Quarantined:</strong> ${lease?.quarantineReason ?? 'The last cleanup failed.'}
      </p>
      <p class="muted">No run can use this device until it is clean.</p>
      <button
        type="button"
        class="primary"
        data-testid="device-clean"
        ?disabled=${this._cleaning || !canClean}
        @click=${() => void this._clean()}
      >
        ${this._cleaning ? 'Cleaning…' : 'Clean and return to service'}
      </button>
      <p role="status" aria-live="polite" data-testid="device-clean-outcome">
        ${this._cleaning
          ? 'Removing apps and checking the device. This can take a few minutes.'
          : this._outcome || nothing}
      </p>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'device-quarantine-notice': DeviceQuarantineNotice;
  }
}
