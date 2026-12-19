// Grid wall of the `#devices` hub: open 15 FPS panes first, every other device on standby.
import { html, nothing } from 'lit';
import { repeat } from 'lit/directives/repeat.js';

import {
  deviceLeaseBadge,
  deviceStreamBlock,
  type FleetDevice,
  isDeviceQuarantined,
} from '@farmslot/protocol';

import {
  type DeviceLayout,
  layoutColumns,
  MAX_WALL_STREAMS,
  type WallTile,
} from './device-hub-model.js';

export interface DeviceHubWallProps {
  tiles: readonly WallTile[];
  layout: DeviceLayout;
  /** Every stream this connection carries is in use: another one has to be paused first. */
  full: boolean;
  /** Shown in the floating window, so the wall must not open a second stream. */
  floatingId: string;
  onStart(key: string): void;
  onPause(key: string): void;
  onClose(key: string): void;
  onFocus(device: FleetDevice): void;
}

function renderTileBody(tile: WallTile, props: DeviceHubWallProps) {
  const { device } = tile;
  if (device && isDeviceQuarantined(device))
    return html`<device-quarantine-notice .device=${device}></device-quarantine-notice>`;
  if (device && device.id === props.floatingId)
    return html`<p class="empty">Shown in the floating window.</p>`;
  const blocked = device ? deviceStreamBlock(device) : null;
  if (blocked) return html`<p class="empty">${blocked}</p>`;
  const key = `${tile.slotId}:${tile.resourceId}`;
  if (tile.state === 'standby')
    return html`<p class="empty">
      <button
        type="button"
        data-testid="device-tile-stream"
        ?disabled=${props.full}
        @click=${() => props.onStart(key)}
      >
        Stream
      </button>
    </p>`;
  return html`<stream-feed
    chromeless
    .slotId=${tile.slotId}
    .resourceId=${tile.resourceId}
    .platform=${device?.platform ?? ''}
    .paused=${tile.state === 'paused'}
  ></stream-feed>`;
}

function renderTile(tile: WallTile, props: DeviceHubWallProps) {
  const { device } = tile;
  const badge = device && deviceLeaseBadge(device);
  return html`<article class="tile" data-testid="device-tile" data-state=${tile.state}>
    <header class="line">
      <span class="name">${device?.name ?? `${tile.slotId} / ${tile.resourceId}`}</span>
      ${badge ? html`<span class="pill" data-tone=${badge.tone}>${badge.text}</span>` : nothing}
    </header>
    <div class="tile-body">${renderTileBody(tile, props)}</div>
    <footer class="line">
      <span class="muted name">${device?.machine ?? tile.slotId}</span>
      <span class="spacer"></span>
      ${tile.state === 'standby'
        ? nothing
        : html`<button
              type="button"
              data-testid="device-tile-pause"
              ?disabled=${tile.state === 'paused' && props.full}
              @click=${() =>
                tile.state === 'paused' ? props.onStart(tile.key) : props.onPause(tile.key)}
            >
              ${tile.state === 'paused' ? 'Resume' : 'Pause'}</button
            ><button type="button" @click=${() => props.onClose(tile.key)}>Close</button>`}
      ${device
        ? html`<button
            type="button"
            data-testid="device-tile-focus"
            @click=${() => props.onFocus(device)}
          >
            Focus
          </button>`
        : nothing}
    </footer>
  </article>`;
}

export function renderDeviceHubWall(props: DeviceHubWallProps) {
  const columns = layoutColumns(props.layout);
  const waiting = props.full && props.tiles.some(({ state }) => state !== 'live');
  return html`${waiting
      ? html`<p class="wall-note" role="status" data-testid="device-wall-full">
          ${MAX_WALL_STREAMS} streams are the most one connection carries. Pause one to start
          another.
        </p>`
      : nothing}
    <div
      class="wall"
      data-testid="device-wall"
      style=${columns ? `grid-template-columns: repeat(${columns}, minmax(0, 1fr))` : nothing}
    >
      ${repeat(
        props.tiles,
        (tile) => tile.key,
        (tile) => renderTile(tile, props),
      )}
      ${props.tiles.length === 0
        ? html`<p class="empty">No device is on, and no slot uses one.</p>`
        : nothing}
    </div>`;
}
