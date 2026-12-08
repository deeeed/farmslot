import { viewChoiceField, viewTextField } from '@farmslot/protocol';

import { buildHash, parseHashRoute } from '../../utils/url-state.js';

import { FLEET_QUICK_STATUS_FILTERS, type FleetQuickStatusFilter } from './fleet-status-filter.js';

export type FleetCanvasGroupBy = 'machine' | 'project' | 'resource';
export type FleetCanvasViewMode = 'card' | 'list';

export interface FleetCanvasUrlState {
  groupBy: FleetCanvasGroupBy;
  viewMode: FleetCanvasViewMode;
  fleetRefreshOpen: boolean;
  statusFilter: FleetQuickStatusFilter;
  search: string;
}

const fields = {
  groupBy: viewChoiceField('group', 'machine', ['machine', 'project', 'resource']),
  viewMode: viewChoiceField('view', 'list', ['card', 'list']),
  refresh: viewChoiceField('refresh', '', ['', '1', 'open', 'true', 'yes', 'on']),
  statusFilter: viewChoiceField('status', 'all', FLEET_QUICK_STATUS_FILTERS),
  search: viewTextField('q', ''),
};

export function fleetCanvasUrlStateFromHash(hash: string = location.hash): FleetCanvasUrlState {
  const { params } = parseHashRoute(hash);
  return {
    groupBy: fields.groupBy.read(params),
    viewMode: fields.viewMode.read(params),
    fleetRefreshOpen: fields.refresh.read(params) !== '',
    statusFilter: fields.statusFilter.read(params),
    search: fields.search.read(params),
  };
}

export function fleetCanvasUrlStateHash(
  state: FleetCanvasUrlState,
  hash: string = location.hash,
): string | null {
  const { route, params } = parseHashRoute(hash);
  if (!route.startsWith('fleet')) return null;
  fields.groupBy.write(params, state.groupBy);
  fields.viewMode.write(params, state.viewMode);
  fields.statusFilter.write(params, state.statusFilter);
  fields.search.write(params, state.search.trim() ? state.search : '');
  viewTextField('refresh').write(params, state.fleetRefreshOpen ? '1' : '');
  return buildHash(route, params);
}
