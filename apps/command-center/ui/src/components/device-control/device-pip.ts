// <device-pip>: the draggable floating window around `<device-control-panel>`.
import { css, html, LitElement, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import './device-control-panel.js';

import { gateway } from '../../gateway-client.js';
import { colors, radii, shadows } from '../../styles/theme-tokens.js';

import { deviceUiStyles } from './device-control.styles.js';
import { devicePip } from './device-pip-store.js';
import { FleetDeviceController } from './fleet-device-query.js';

const EDGE_PX = 8;
const HEADER_PX = 34;
const NUDGE_PX = 24;

@customElement('device-pip')
export class DevicePip extends LitElement {
  @property() deviceId = '';
  @state() private _tools = false;

  private readonly _fleet = new FleetDeviceController(this);
  private _grab: { dx: number; dy: number } | null = null;
  private _stopConnection?: () => void;

  static styles = [
    deviceUiStyles,
    css`
      :host {
        position: fixed;
        right: 18px;
        bottom: 18px;
        z-index: 900;
        display: flex;
        flex-direction: column;
        width: min(380px, calc(100vw - 16px));
        height: min(620px, calc(100vh - 16px));
        min-width: 260px;
        min-height: 240px;
        overflow: hidden;
        resize: both;
        background: ${unsafeCSS(colors.bgBase)};
        border: 1px solid ${unsafeCSS(colors.accent)};
        border-radius: ${unsafeCSS(radii.lg)};
        box-shadow: ${unsafeCSS(shadows.elevated)};
      }
      header {
        display: flex;
        flex: none;
        align-items: center;
        gap: 8px;
        height: ${HEADER_PX}px;
        padding: 0 8px 0 12px;
        background: ${unsafeCSS(colors.bgCard)};
        cursor: grab;
        touch-action: none;
        user-select: none;
      }
      header:active {
        cursor: grabbing;
      }
      header:focus-visible {
        outline: 2px solid ${unsafeCSS(colors.accentHover)};
        outline-offset: -2px;
      }
      device-control-panel {
        height: auto;
      }
    `,
  ];

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('resize', this._keepInView);
    this._stopConnection = gateway.onConnectionChange((connection) => {
      if (connection === 'auth_required') devicePip.close();
    });
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener('resize', this._keepInView);
    this._stopConnection?.();
  }

  private _moveTo(left: number, top: number) {
    const maxLeft = Math.max(EDGE_PX, window.innerWidth - this.offsetWidth - EDGE_PX);
    const maxTop = Math.max(EDGE_PX, window.innerHeight - HEADER_PX - EDGE_PX);
    Object.assign(this.style, {
      left: `${Math.min(maxLeft, Math.max(EDGE_PX, left))}px`,
      top: `${Math.min(maxTop, Math.max(EDGE_PX, top))}px`,
      right: 'auto',
      bottom: 'auto',
    });
  }

  private readonly _keepInView = () => {
    const box = this.getBoundingClientRect();
    this._moveTo(box.left, box.top);
  };

  private readonly _dragStart = (event: PointerEvent) => {
    if (event.button !== 0 || event.target !== event.currentTarget) return;
    const box = this.getBoundingClientRect();
    this._grab = { dx: event.clientX - box.left, dy: event.clientY - box.top };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  };

  private readonly _drag = (event: PointerEvent) => {
    if (this._grab) this._moveTo(event.clientX - this._grab.dx, event.clientY - this._grab.dy);
  };

  private readonly _dragEnd = () => {
    this._grab = null;
  };

  private readonly _nudge = (event: KeyboardEvent) => {
    const step = {
      ArrowLeft: [-NUDGE_PX, 0],
      ArrowRight: [NUDGE_PX, 0],
      ArrowUp: [0, -NUDGE_PX],
      ArrowDown: [0, NUDGE_PX],
    }[event.key];
    if (!step || event.target !== event.currentTarget) return;
    event.preventDefault();
    const box = this.getBoundingClientRect();
    this._moveTo(box.left + (step[0] ?? 0), box.top + (step[1] ?? 0));
  };

  render() {
    const device = this._fleet.devices.find((candidate) => candidate.id === this.deviceId);
    return html`<header
        tabindex="0"
        aria-label="Floating device window. Drag it, or move it with the arrow keys."
        data-testid="device-pip-handle"
        @pointerdown=${this._dragStart}
        @pointermove=${this._drag}
        @pointerup=${this._dragEnd}
        @pointercancel=${this._dragEnd}
        @keydown=${this._nudge}
      >
        ${device?.machine ?? 'Device'}
        <span class="spacer" style="pointer-events:none"></span>
        <button type="button" data-testid="device-pip-close" @click=${() => devicePip.close()}>
          Close
        </button>
      </header>
      <device-control-panel
        floating
        .device=${device}
        .toolsOpen=${this._tools}
        @device-tools-toggle=${() => {
          this._tools = !this._tools;
        }}
        @device-cleaned=${this._fleet.reread}
      ></device-control-panel>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'device-pip': DevicePip;
  }
}
