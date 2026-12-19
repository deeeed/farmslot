// index.ts — Unified domain route table composed from acyclic gateway route modules

import { aiCopilotRoutes } from './ai-copilot.js';
import { configWorkspaceRoutes } from './config-workspace.js';
import { deviceRoutes } from './devices.js';
import { fleetSlotsRoutes } from './fleet-slots.js';
import { gatewayAdminRoutes } from './gateway-admin.js';
import { planningRoutes } from './planning.js';
import { prDecisionsRoutes } from './pr-decisions.js';
import { resourcesRoutes } from './resources.js';
import { streamRoutes } from './stream.js';
import { terminalRoutes } from './terminal.js';
import type { DomainRouteHandler, DomainRouteTable } from './types.js';
import { workbenchRoutes } from './workbench.js';

const DOMAIN_TABLES: readonly DomainRouteTable[] = [
  gatewayAdminRoutes,
  fleetSlotsRoutes,
  planningRoutes,
  terminalRoutes,
  streamRoutes,
  prDecisionsRoutes,
  configWorkspaceRoutes,
  resourcesRoutes,
  deviceRoutes,
  aiCopilotRoutes,
  workbenchRoutes,
];

function mergeDomainRouteTables(
  tables: readonly DomainRouteTable[],
): ReadonlyMap<string, DomainRouteHandler> {
  const merged = new Map<string, DomainRouteHandler>();
  for (const table of tables) {
    for (const [method, handler] of Object.entries(table)) {
      if (merged.has(method)) {
        throw new Error(`Duplicate gateway RPC route registered for method: ${method}`);
      }
      merged.set(method, handler);
    }
  }
  return merged;
}

export const DOMAIN_ROUTE_HANDLERS: ReadonlyMap<string, DomainRouteHandler> =
  mergeDomainRouteTables(DOMAIN_TABLES);
