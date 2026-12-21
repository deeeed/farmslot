import type { ReactiveController, ReactiveControllerHost } from 'lit';

import {
  FleetHealthFeed,
  type FleetHealthFeedState,
  type FleetHealthGetResult,
  type FleetHealthRefreshParams,
  type FleetHealthRefreshResult,
  Methods,
} from '@farmslot/protocol';

import { gateway } from '../gateway-client.js';

/** The page's one copy of fleet health, read while a pill or the Doctor shows it. */
export const fleetHealthFeed = new FleetHealthFeed({
  get: () => gateway.request<FleetHealthGetResult>(Methods.FLEET_HEALTH_GET),
  refresh: (params, timeoutMs) =>
    gateway.request<FleetHealthRefreshResult>(Methods.FLEET_HEALTH_REFRESH, params, timeoutMs),
  onUpdated: (event, listener) => gateway.subscribe(event, listener),
  isConnected: () => gateway.connectionState === 'connected',
  identity: () => JSON.stringify([gateway.gatewayUrl, gateway.authenticatedPrincipalId]),
  onConnectionChange: (listener) => gateway.onConnectionChange(listener),
});

/** Renders its host on every fleet health change; `times` also keeps uptimes and check times current. */
export class FleetHealthController implements ReactiveController {
  private stop?: () => void;

  constructor(
    private readonly host: ReactiveControllerHost,
    private readonly times = false,
  ) {
    host.addController(this);
  }

  get state(): FleetHealthFeedState {
    return fleetHealthFeed.state();
  }

  refresh(params?: FleetHealthRefreshParams): void {
    void fleetHealthFeed.refresh(params);
  }

  hostConnected(): void {
    const update = () => this.host.requestUpdate();
    this.stop = this.times ? fleetHealthFeed.follow(update) : fleetHealthFeed.subscribe(update);
  }

  hostDisconnected(): void {
    this.stop?.();
    this.stop = undefined;
  }
}
