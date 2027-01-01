import {
  viewIntegerField,
  viewListField,
  viewStateParams,
  viewToggleField,
  viewToggleMapField,
} from '@farmslot/protocol';

export const DEFAULT_SIDEBAR_WIDTH = 260;
export const MIN_SIDEBAR_WIDTH = 180;
export const MAX_SIDEBAR_WIDTH = 420;
export const SIDEBAR_PANEL_FIELD = viewToggleField('panels', 'sidebar', false);
/** Whether a farm without projects shows its farm routes in the sidebar. */
export const FARM_NAV_FIELD = viewToggleField('panels', 'farmNav', false);
export const SIDEBAR_WIDTH_FIELD = viewIntegerField('sidebarWidth', DEFAULT_SIDEBAR_WIDTH);
export const GLOBAL_PROJECTS_FIELD = viewListField('projects', [], 'csv');
export const GLOBAL_MACHINES_FIELD = viewListField('machines', [], 'csv');

export interface InheritShellViewStateOptions {
  /** Carry active global `projects`/`machines` filters unless destination specifies them. Default: true. */
  inheritGlobalFilters?: boolean;
}

export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_SIDEBAR_WIDTH;
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, Math.round(width)));
}

/** The parameters without the shell's own, which its links inherit from the page. */
export function withoutShellViewState(params: URLSearchParams): URLSearchParams {
  return viewStateParams(params, (values) => {
    values.set(SIDEBAR_PANEL_FIELD, false);
    values.set(FARM_NAV_FIELD, false);
    values.set(SIDEBAR_WIDTH_FIELD, DEFAULT_SIDEBAR_WIDTH);
    values.set(GLOBAL_PROJECTS_FIELD, []);
    values.set(GLOBAL_MACHINES_FIELD, []);
  });
}

/** Shell choices belong to every workspace route. Destination choices remain authoritative. */
export function inheritSidebarViewState(
  params: URLSearchParams,
  source: URLSearchParams,
  options: InheritShellViewStateOptions = {},
): URLSearchParams {
  const inheritGlobalFilters = options.inheritGlobalFilters !== false;
  return viewStateParams(params, (values) => {
    const chosen = viewToggleMapField('panels').read(params);
    if (!('sidebar' in chosen)) values.set(SIDEBAR_PANEL_FIELD, SIDEBAR_PANEL_FIELD.read(source));
    if (!('farmNav' in chosen) && FARM_NAV_FIELD.read(source)) values.set(FARM_NAV_FIELD, true);
    const width = SIDEBAR_WIDTH_FIELD;
    if (!params.has(width.key)) values.set(width, clampSidebarWidth(width.read(source)));
    if (inheritGlobalFilters) {
      if (!params.has(GLOBAL_PROJECTS_FIELD.key)) {
        values.set(GLOBAL_PROJECTS_FIELD, GLOBAL_PROJECTS_FIELD.read(source));
      }
      if (!params.has(GLOBAL_MACHINES_FIELD.key)) {
        values.set(GLOBAL_MACHINES_FIELD, GLOBAL_MACHINES_FIELD.read(source));
      }
    }
  });
}
