// <device-stream-picker>: adds a stream that no device inventory lists, such as a slot's browser.
import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  type FleetDevice,
  Methods,
  type ResourceListResult,
  type SlotStatus,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { type AppState, getState } from '../../state.js';
import { colors, radii, shadows } from '../../styles/theme-tokens.js';
import { deviceUiStyles } from '../device-control/device-control.styles.js';
import { readStored } from '../shared/read-current.js';

import { type OtherStream, otherStreams } from './device-hub-model.js';

@customElement('device-stream-picker')
export class DeviceStreamPicker extends LitElement {
  @property({ attribute: false }) devices: readonly FleetDevice[] = [];
  @property({ attribute: false }) filters: AppState['globalFilters'] = getState().globalFilters;
  @property({ type: Boolean }) disabled = false;
  @state() private _open = false;
  @state() private _loading = false;
  @state() private _streams: readonly OtherStream[] = [];
  @state() private _failed: readonly string[] = [];

  static styles = [
    deviceUiStyles,
    css`
      :host {
        position: relative;
      }
      .list {
        position: absolute;
        z-index: 5;
        top: calc(100% + 4px);
        right: 0;
        display: flex;
        flex-direction: column;
        gap: 4px;
        width: 280px;
        max-height: 320px;
        overflow-y: auto;
        padding: 8px;
        background: ${unsafeCSS(colors.bgCard)};
        border: 1px solid var(--dc-border);
        border-radius: ${unsafeCSS(radii.md)};
        box-shadow: ${unsafeCSS(shadows.elevated)};
      }
      .list button {
        display: flex;
        gap: 6px;
        text-align: left;
      }
      p {
        margin: 0;
        line-height: 1.45;
        overflow-wrap: anywhere;
      }
    `,
  ];

  private _slots(): SlotStatus[] {
    const { projects, machines } = this.filters;
    return (getState().fleet?.slots ?? []).filter(
      (slot) =>
        (projects.length === 0 || projects.includes(slot.project)) &&
        (machines.length === 0 || machines.includes(slot.machine)),
    );
  }

  /** One cached read per visible slot, and only once somebody asks for the list. */
  private async _load() {
    this._loading = true;
    const slots = this._slots();
    const reads = await Promise.allSettled(
      slots.map((slot) =>
        readStored(
          resourceQuery<ResourceListResult>(Methods.RESOURCE_LIST, { slotId: slot.slot }),
        ).then(({ resources }) => otherStreams(slot, resources, this.devices)),
      ),
    );
    this._streams = reads.flatMap((read) => (read.status === 'fulfilled' ? read.value : []));
    this._failed = slots
      .filter((_, at) => reads[at]?.status === 'rejected')
      .map(({ slot }) => slot);
    this._loading = false;
  }

  private _toggle() {
    this._open = !this._open;
    if (this._open) void this._load();
  }

  private _pick(key: string) {
    this._open = false;
    this.dispatchEvent(new CustomEvent('stream-picked', { detail: key }));
  }

  private _renderList() {
    return html`<div class="list" data-testid="device-stream-list">
      ${this._streams.map(
        ({ key, label, status }) =>
          html`<button type="button" data-stream=${key} @click=${() => this._pick(key)}>
            <span>${label}</span><span class="spacer"></span><span class="muted">${status}</span>
          </button>`,
      )}
      ${this._loading
        ? html`<p class="muted">Loading…</p>`
        : this._streams.length === 0
          ? html`<p class="muted">No slot has another stream, such as a browser.</p>`
          : nothing}
      ${this._failed.length > 0
        ? html`<p class="problem">Could not read ${this._failed.join(', ')}.</p>`
        : nothing}
    </div>`;
  }

  render() {
    return html`<button
        type="button"
        data-testid="device-add-stream"
        aria-expanded=${this._open ? 'true' : 'false'}
        ?disabled=${this.disabled}
        @click=${this._toggle}
      >
        Add stream</button
      >${this._open ? this._renderList() : nothing}`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'device-stream-picker': DeviceStreamPicker;
  }
}
