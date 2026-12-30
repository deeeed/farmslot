// The tab's control sessions. They live outside the panels so a device keeps its session when
// its panel moves between the inspector and the floating window. Never stored, never in a URL.
import {
  type DeviceControlChangedPayload,
  type DeviceControlReleaseResult,
  type DeviceControlSession,
  type DeviceControlTakeOverResult,
  type DeviceInputEvent,
  type DeviceInputParams,
  DeviceMethods,
  type DeviceSlotBinding,
  type DeviceToolsHostResult,
  Events,
  type FleetDevice,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import type { PaintedFrame } from '../stream-feed/painted-frame.js';

import { deviceRefusal } from './device-refusals.js';

/** Quiescing a worker takes up to 5 s and the input backend then has to start. */
const TAKE_OVER_TIMEOUT_MS = 45_000;
/** The node waits up to two minutes for a cold boot. */
const BOOT_TIMEOUT_MS = 150_000;

export interface DeviceControlState {
  phase: 'idle' | 'taking' | 'held' | 'releasing';
  session?: DeviceControlSession;
  quiescedRunId?: string;
  booting?: boolean;
  /** Refused because a run started after the fleet said there was none: ask before stopping it. */
  inUse?: boolean;
  /** Why control was refused or ended. */
  notice?: string;
}

const IDLE: DeviceControlState = { phase: 'idle' };
const ENDED_BY: Readonly<Record<NonNullable<DeviceControlChangedPayload['endedBy']>, string>> = {
  disconnect: 'Control ended: the connection dropped.',
  revoked: 'Control ended: your access was revoked.',
  'stale-target': 'Control ended: the device was reassigned or restarted.',
  'node-lost': 'Control ended: the machine went offline.',
};

class DeviceControlClient {
  private readonly states = new Map<string, DeviceControlState>();
  private readonly viewers = new Map<string, Set<() => void>>();

  constructor() {
    gateway.subscribe<DeviceControlChangedPayload>(Events.DEVICE_CONTROL_CHANGED, (payload) => {
      if (payload.held) return;
      for (const [id, state] of this.states)
        if (state.session?.target.physicalId === payload.physicalId)
          this.end(id, payload.endedBy ? ENDED_BY[payload.endedBy] : undefined);
    });
    gateway.onConnectionChange((connection) => {
      if (connection === 'connected') return;
      for (const [id, state] of this.states)
        if (state.session)
          this.end(id, 'Control ended: the connection dropped. Take control again when ready.');
    });
  }

  state(deviceId: string): DeviceControlState {
    return this.states.get(deviceId) ?? IDLE;
  }

  /** Control is released when the last panel showing the device goes away. */
  attach(deviceId: string, onChange: () => void): () => void {
    const viewers = this.viewers.get(deviceId) ?? new Set();
    viewers.add(onChange);
    this.viewers.set(deviceId, viewers);
    return () => {
      viewers.delete(onChange);
      // A move between surfaces mounts the new panel in the same turn.
      setTimeout(() => {
        if (viewers.size === 0) void this.release(deviceId);
      });
    };
  }

  /** Without `consent` to stop a run, the gateway refuses instead of stopping one. */
  async take(
    device: FleetDevice,
    binding: DeviceSlotBinding,
    reason: string,
    consent: boolean,
  ): Promise<void> {
    if (this.state(device.id).phase !== 'idle') return;
    this.set(device.id, { phase: 'taking' });
    try {
      const { session, quiescedRunId } = await gateway.request<DeviceControlTakeOverResult>(
        DeviceMethods.takeOver,
        { ...binding, reason, ...(consent ? {} : { expectIdle: true }) },
        TAKE_OVER_TIMEOUT_MS,
      );
      this.set(device.id, { phase: 'held', session, quiescedRunId });
      if (!this.viewers.get(device.id)?.size) await this.release(device.id);
    } catch (error) {
      const { code, message } = deviceRefusal(error);
      this.set(device.id, { phase: 'idle', notice: message, inUse: code === 'DEVICE_IN_USE' });
    }
  }

  /** Takes control of a simulator nobody uses and starts it; its picture follows on its own. */
  async boot(device: FleetDevice, binding: DeviceSlotBinding): Promise<void> {
    await this.take(device, binding, 'Boot from Command Center', false);
    const { phase, session } = this.state(device.id);
    if (phase !== 'held' || !session) return;
    this.set(device.id, { ...this.state(device.id), booting: true });
    let notice: string | undefined;
    try {
      const result = await gateway.request<DeviceToolsHostResult>(
        DeviceMethods.hostTool,
        { controlId: session.controlId, action: { tool: 'boot' } },
        BOOT_TIMEOUT_MS,
      );
      if (result.session) this.refresh(device.id, result.session);
      if (!result.ok) notice = result.detail ?? 'The simulator did not boot.';
    } catch (error) {
      notice = deviceRefusal(error).message;
    }
    const state = this.state(device.id);
    if (state.session?.controlId === session.controlId)
      this.set(device.id, { ...state, booting: false, notice });
  }

  async release(deviceId: string): Promise<void> {
    const state = this.state(deviceId);
    if (state.phase !== 'held' || !state.session) return;
    this.set(deviceId, { ...state, phase: 'releasing' });
    try {
      await gateway.request<DeviceControlReleaseResult>(DeviceMethods.release, {
        controlId: state.session.controlId,
      });
      this.end(deviceId);
    } catch (error) {
      // The gateway did not confirm: say so instead of showing the device as given back.
      if (this.state(deviceId).phase === 'releasing')
        this.set(deviceId, {
          ...state,
          notice: `Not released yet: ${deviceRefusal(error).message}`,
        });
    }
  }

  input(deviceId: string, event: DeviceInputEvent, painted: PaintedFrame): Promise<unknown> {
    const session = this.state(deviceId).session;
    if (!session) return Promise.resolve();
    const { physicalId, windowId, handoffEpoch } = session.target;
    const params: DeviceInputParams = {
      controlId: session.controlId,
      physicalId,
      ...(windowId ? { windowId } : {}),
      handoffEpoch,
      captureGeneration: painted.captureGeneration,
      geometryGeneration: painted.geometryGeneration,
      event,
    };
    return gateway.request(DeviceMethods.input, params);
  }

  /** A host tool can change the session's input and epoch; the next packet must name the new one. */
  refresh(deviceId: string, session: DeviceControlSession): void {
    const state = this.state(deviceId);
    if (state.session?.controlId === session.controlId) this.set(deviceId, { ...state, session });
  }

  /** Drops the session locally. Nothing ever takes control back by itself. */
  end(deviceId: string, notice?: string): void {
    this.set(deviceId, { phase: 'idle', notice });
  }

  private set(deviceId: string, state: DeviceControlState): void {
    this.states.set(deviceId, state);
    for (const onChange of this.viewers.get(deviceId) ?? []) onChange();
  }
}

export const deviceControl = new DeviceControlClient();
