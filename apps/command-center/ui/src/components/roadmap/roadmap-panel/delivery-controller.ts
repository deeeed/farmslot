import type { RoadmapDeliverySummary, RoadmapGetResult } from '@farmslot/protocol';
import { Methods } from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { ResourceQueryController } from '../../shared/resource-query-controller.js';
import { deliverySummaryFor } from '../roadmap-panel-model.js';

import { getRoadmapDeliveryView } from './selection-model.js';
import type { RoadmapPanelHost } from './types.js';

/**
 * Detail lineage always comes from the gateway projection: `roadmap.get` when
 * connected, the injected `delivery` property in the dev harness. The loaded
 * run page is never consulted — a historical run outside it must stay visible.
 */
export function syncDeliveryDetail(host: RoadmapPanelHost, itemId: string): void {
  const injected = (host.delivery ?? []).find((entry) => entry.roadmapItemId === itemId);
  if (injected) {
    host._deliveryDetail = injected;
    return;
  }
  if (host.delivery) {
    host._deliveryDetail = null;
    return;
  }
  if (host._deliveryDetail?.roadmapItemId === itemId) return;
  host._deliveryDetail = null;
  loadDeliveryDetail(host, itemId);
}

function loadDeliveryDetail(host: RoadmapPanelHost, itemId: string): void {
  host._detailQuery.setQuery(resourceQuery(Methods.ROADMAP_GET, { itemId }));
  host._deliveryDetail = host._detailQuery.state.data?.delivery ?? null;
  host._deliveryDetailLoading = host._detailQuery.state.status === 'loading';
}

export function getDeliverySummaryFor(
  host: RoadmapPanelHost,
  itemId: string,
): RoadmapDeliverySummary | null {
  return deliverySummaryFor(itemId, host._deliverySummaries, host.delivery ?? []);
}

export function setDeliveredExpanded(host: RoadmapPanelHost, open: boolean): void {
  if (host._deliveredExpanded === open) return;
  host._deliveredExpanded = open;
  if (open) loadDeliveredDetails(host);
  else clearDeliveredQueries(host);
}

export function clearDeliveredQueries(host: RoadmapPanelHost): void {
  for (const controller of host._deliveredQueries.values()) {
    controller.hostDisconnected();
    host.removeController(controller);
  }
  host._deliveredQueries.clear();
  host._deliveredDetails = [];
  host._deliveredLoading = false;
}

export function loadDeliveredDetails(host: RoadmapPanelHost): void {
  const deliveryView = getRoadmapDeliveryView(host);
  if (host.delivery) {
    host._deliveredDetails = host.delivery.filter((entry) =>
      deliveryView.delivered.some((item) => item.id === entry.roadmapItemId),
    );
    host._deliveredLoading = false;
    return;
  }
  const ids = new Set(deliveryView.delivered.map((item) => item.id));
  for (const [id, controller] of host._deliveredQueries) {
    if (!ids.has(id)) {
      controller.hostDisconnected();
      host.removeController(controller);
      host._deliveredQueries.delete(id);
    }
  }
  const adopt = () => {
    const states = [...host._deliveredQueries.values()].map((controller) => controller.state);
    host._deliveredDetails = states.flatMap((state) =>
      state.data?.delivery ? [state.data.delivery] : [],
    );
    host._deliveredLoading = states.some((state) => state.status === 'loading');
  };
  for (const itemId of ids) {
    if (!host._deliveredQueries.has(itemId)) {
      const controller = new ResourceQueryController<RoadmapGetResult>(host, adopt);
      host._deliveredQueries.set(itemId, controller);
      controller.setQuery(resourceQuery(Methods.ROADMAP_GET, { itemId }));
    }
  }
  adopt();
}
