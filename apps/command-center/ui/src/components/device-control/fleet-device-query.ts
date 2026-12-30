import type { ReactiveController, ReactiveControllerHost } from 'lit';

import {
  type DeviceControlChangedPayload,
  type DeviceInventoryFleetResult,
  Events,
  Methods,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { gateway } from '../../gateway-client.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

/** The cached fleet inventory, reread when anyone takes or gives back a device. */
export class FleetDeviceController implements ReactiveController {
  private readonly query: ResourceQueryController<DeviceInventoryFleetResult>;
  private stop?: () => void;

  constructor(host: ReactiveControllerHost) {
    host.addController(this);
    this.query = new ResourceQueryController<DeviceInventoryFleetResult>(host);
    this.query.setQuery(resourceQuery(Methods.DEVICE_INVENTORY_FLEET, {}));
  }

  get state() {
    return this.query.state;
  }

  get devices() {
    return this.state.data?.devices ?? [];
  }

  readonly reread = (): void => void this.query.retry();

  /** A read already on its way may predate the change. */
  private readonly rereadAfterChange = (): void => void this.query.retryAfterWrite();

  hostConnected(): void {
    this.stop = gateway.subscribe<DeviceControlChangedPayload>(
      Events.DEVICE_CONTROL_CHANGED,
      this.rereadAfterChange,
    );
  }

  hostDisconnected(): void {
    this.stop?.();
  }
}
