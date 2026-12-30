// Stateless pieces of `<device-control-panel>`: the HUD, the hardware keys and the dialog text.
import { html, nothing } from 'lit';

import {
  canBootSimulator,
  deviceHolderRun,
  type DeviceNamedKey,
  type DeviceSlotBinding,
  type FleetDevice,
} from '@farmslot/protocol';

import type { StreamFeedStats } from '../stream-feed/stream-feed.js';

import { deviceControl, type DeviceControlState } from './device-control-client.js';

export interface DeviceHud {
  stats: StreamFeedStats;
  /** Milliseconds since the last frame was painted; null before the first one. */
  frameAgeMs: number | null;
  /** Browser → gateway → device acknowledgement of the last input. */
  inputMs: number | null;
}

const duration = (ms: number) =>
  ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;

const TIER_TEXT = { grid: 'Grid 15', focus: 'Focus 60' } as const;

function renderDeviceHud(hud: DeviceHud | null) {
  if (!hud || hud.stats.presentedFrames === 0) return nothing;
  const { stats, frameAgeMs, inputMs } = hud;
  return html`<span class="pill" data-hud="fps" title="Frames painted in the last second"
      >${stats.presentedFps} fps</span
    >
    ${stats.effectiveTier
      ? html`<span class="pill" data-hud="tier" title="Tier the gateway granted"
          >${TIER_TEXT[stats.effectiveTier]}</span
        >`
      : nothing}
    <span class="pill" data-hud="codec">H.264 ${stats.lastWidth}×${stats.lastHeight}</span>
    ${frameAgeMs === null
      ? nothing
      : html`<span class="pill" data-hud="age" title="A still screen sends no new frames"
          >last frame ${duration(frameAgeMs)} ago</span
        >`}
    ${inputMs === null
      ? nothing
      : html`<span class="pill" data-hud="input" title="Round trip of the last input"
          >input ${duration(inputMs)}</span
        >`}`;
}

const HARDWARE_KEYS: Readonly<
  Record<FleetDevice['platform'], ReadonlyArray<readonly [DeviceNamedKey, string]>>
> = {
  android: [
    ['back', 'Back'],
    ['home', 'Home'],
    ['app-switch', 'Recents'],
    ['lock', 'Lock'],
  ],
  ios: [
    ['home', 'Home'],
    ['lock', 'Lock'],
  ],
};

function renderHardwareKeys(
  platform: FleetDevice['platform'],
  disabled: boolean,
  press: (key: DeviceNamedKey) => void,
) {
  return HARDWARE_KEYS[platform].map(
    ([key, label]) =>
      html`<button type="button" data-key=${key} ?disabled=${disabled} @click=${() => press(key)}>
        ${label}
      </button>`,
  );
}

export function renderDeviceFoot(
  platform: FleetDevice['platform'],
  hud: DeviceHud | null,
  { held, canInput }: { held: boolean; canInput: boolean },
  press: (key: DeviceNamedKey) => void,
) {
  return html`<div class="bar foot">
    ${held ? renderHardwareKeys(platform, !canInput, press) : nothing}
    <div class="hud">
      ${renderDeviceHud(hud)}
      ${canInput
        ? html`<span class="muted">Click the screen to type. Shift+Tab leaves it.</span>`
        : nothing}
    </div>
  </div>`;
}

/** Starts a simulator nobody uses, where its picture would be. */
export function renderBoot(
  device: FleetDevice,
  binding: DeviceSlotBinding | null,
  { phase, booting, inUse }: DeviceControlState,
) {
  if (booting) return html`<br />Booting…`;
  if (!binding || phase !== 'idle' || inUse || !canBootSimulator(device)) return nothing;
  return html`<br /><button
      type="button"
      class="primary"
      data-testid="device-boot"
      @click=${() => void deviceControl.boot(device, binding)}
    >
      Boot simulator
    </button>`;
}

export function renderTakeControlDialog(
  device: FleetDevice,
  confirm: (reason: string) => void,
  close: () => void,
) {
  const run = deviceHolderRun(device);
  return html`<form
    method="dialog"
    @submit=${(event: SubmitEvent) => {
      event.preventDefault();
      const form = event.currentTarget as HTMLFormElement;
      const reason = String(new FormData(form).get('reason') ?? '').trim();
      if (reason) confirm(reason);
    }}
  >
    <h2 id="take-control-title">Take control of ${device.name}?</h2>
    ${run
      ? html`<p>
            This pauses run <strong>${run}</strong> and stops its worker. If the worker does not
            stop, you do not get control.
          </p>
          <p>
            The run is marked as touched by a person. Its proofs on this device will need a full
            replay before they count.
          </p>`
      : html`<p>
          No run you can see holds this device. Any run that does will be paused, and its proofs
          will need a full replay.
        </p>`}
    <label
      >Reason
      <input
        name="reason"
        required
        maxlength="200"
        autocomplete="off"
        placeholder="What you want to check"
      />
    </label>
    <div class="actions">
      <button type="button" @click=${close}>Cancel</button>
      <button type="submit" class="primary" data-testid="take-control-confirm">
        ${run ? 'Pause run and take control' : 'Take control'}
      </button>
    </div>
  </form>`;
}
