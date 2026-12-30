// Host and device inventory rail of the `#devices` hub.
import { html, nothing } from 'lit';

import {
  type DeviceInventorySource,
  deviceLeaseBadge,
  deviceSlotSummary,
  deviceStateText,
  type FleetDevice,
  type FleetDeviceMachine,
  isDeviceQuarantined,
} from '@farmslot/protocol';

import { isIdleExtra, type MachineGroup } from './device-hub-model.js';

export interface DeviceHubRailProps {
  machines: readonly FleetDeviceMachine[];
  selectedMachines: readonly string[];
  groups: readonly MachineGroup[];
  focusedId: string;
  loading: boolean;
  error: string;
  onMachines(machines: string[]): void;
  onFocus(device: FleetDevice): void;
  onRefresh(): void;
}

const failedSources = (sources: readonly DeviceInventorySource[]) =>
  sources.filter((source) => !source.ok);

function sourceProblem({ tool, detail, notInstalled }: DeviceInventorySource): string {
  if (notInstalled) return `${tool} is not installed on this host`;
  return `${tool} did not answer${detail ? `: ${detail}` : ''}`;
}

function renderDevice(device: FleetDevice, props: DeviceHubRailProps) {
  const badge = deviceLeaseBadge(device);
  const waiters = device.lease?.waiters ?? 0;
  const { slots, runs } = deviceSlotSummary(device);
  const slotIds = device.slots.map(({ slotId }) => slotId).join(', ');
  const dot = isDeviceQuarantined(device) ? 'error' : device.running ? 'running' : 'off';
  return html`<button
    type="button"
    class="device"
    data-testid="device-row"
    data-device-id=${device.id}
    aria-current=${props.focusedId === device.id ? 'true' : nothing}
    @click=${() => props.onFocus(device)}
  >
    <span class="line">
      <span class="dot" data-state=${dot}></span>
      <span class="name" title=${device.canonicalId}>${device.name}</span>
      <span class="muted">${device.platform === 'ios' ? 'iOS' : 'Android'}</span>
    </span>
    <span class="line">
      <span class="pill" data-tone=${badge.tone}>${badge.text}</span>
      ${slots
        ? html`<span class="pill" data-testid="device-slots" title=${slotIds}>${slots}</span>`
        : nothing}
      ${runs.length > 1 ? html`<span class="pill">${runs.length} active runs</span>` : nothing}
      ${waiters > 0 ? html`<span class="pill">${waiters} waiting</span>` : nothing}
      <span class="spacer"></span>
      <span class="muted">${deviceStateText(device)}</span>
    </span>
  </button>`;
}

function renderGroup({ machine, devices }: MachineGroup, props: DeviceHubRailProps) {
  const failed = failedSources(machine.sources);
  const extras = devices.filter(isIdleExtra);
  return html`<section data-machine=${machine.machine} data-online=${String(machine.online)}>
    <h3>
      ${machine.machine}
      ${machine.online ? nothing : html`<span class="pill" data-tone="error">offline</span>`}
      <span class="spacer"></span>
      <span class="muted">${devices.length}</span>
    </h3>
    ${machine.detail ? html`<p class="degraded">${machine.detail}</p>` : nothing}
    ${!machine.online && machine.collectedAt
      ? html`<p class="degraded">
          Last seen ${new Date(machine.collectedAt).toLocaleString()}. States below are old.
        </p>`
      : nothing}
    ${failed.map(
      (source) =>
        html`<p class="degraded" data-testid="device-source-failed">
          ${sourceProblem(source)}. Some devices may be missing.
        </p>`,
    )}
    ${devices.filter((device) => !isIdleExtra(device)).map((device) => renderDevice(device, props))}
    ${extras.length > 0
      ? html`<details
          data-testid="device-extras"
          ?open=${extras.some(({ id }) => id === props.focusedId)}
        >
          <summary>${extras.length} off, used by no slot</summary>
          ${extras.map((device) => renderDevice(device, props))}
        </details>`
      : nothing}
  </section>`;
}

function renderChips(props: DeviceHubRailProps) {
  const { machines, selectedMachines } = props;
  const toggle = (machine: string) =>
    props.onMachines(
      selectedMachines.includes(machine)
        ? selectedMachines.filter((other) => other !== machine)
        : [...selectedMachines, machine],
    );
  return html`<div class="chips" role="group" aria-label="Filter by host">
    <button
      type="button"
      aria-pressed=${selectedMachines.length === 0 ? 'true' : 'false'}
      @click=${() => props.onMachines([])}
    >
      All hosts
    </button>
    ${machines.map(
      ({ machine }) =>
        html`<button
          type="button"
          data-host-chip=${machine}
          aria-pressed=${selectedMachines.includes(machine) ? 'true' : 'false'}
          @click=${() => toggle(machine)}
        >
          ${machine}
        </button>`,
    )}
  </div>`;
}

export function renderDeviceHubRail(props: DeviceHubRailProps) {
  return html`<aside class="rail" data-testid="device-rail">
    <div class="rail-head">
      <div class="line">
        <strong>Devices</strong>
        <span class="spacer"></span>
        <button type="button" @click=${props.onRefresh}>Refresh</button>
      </div>
      ${renderChips(props)}
    </div>
    <div class="rail-list">
      ${props.error ? html`<p class="problem" role="alert">${props.error}</p>` : nothing}
      ${props.groups.map((group) => renderGroup(group, props))}
      ${props.groups.length === 0
        ? html`<p class="muted">
            ${props.loading
              ? 'Loading devices…'
              : props.error
                ? ''
                : 'No machine reported devices.'}
          </p>`
        : nothing}
    </div>
  </aside>`;
}
