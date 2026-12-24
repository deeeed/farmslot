import { WORKBENCH_POSITIONS, type WorkbenchPosition } from '@farmslot/protocol';

import { safeLsGet, safeLsSet } from './storage.js';

/** Where an open workbench sits. Whether it is open is saved with the slot or session. */
export type WorkbenchDock = Exclude<WorkbenchPosition, 'closed'>;

/** One route's workbench: where it opens, and the share of the screen it takes there. */
export interface WorkbenchPrefs {
  dock: WorkbenchDock;
  /** Its share of the width beside the main column. */
  side: number;
  /** Its share of the height above the main column. */
  top: number;
  /** The first pane's share of the height when split. */
  split: number;
  /** Sizes of a route's own parts, in pixels. */
  sizes: Record<string, number>;
  /** What the operator chose in a route's own parts, by name. */
  choices?: Record<string, string>;
}

export const DEFAULT_WORKBENCH_PREFS: WorkbenchPrefs = {
  dock: 'side',
  side: 0.5,
  top: 0.5,
  split: 0.5,
  sizes: {},
};

export const MIN_WORKBENCH_SHARE = 0.2;
export const MAX_WORKBENCH_SHARE = 0.8;

export function clampWorkbenchShare(share: number): number {
  if (!Number.isFinite(share)) return 0.5;
  const clamped = Math.min(MAX_WORKBENCH_SHARE, Math.max(MIN_WORKBENCH_SHARE, share));
  return Math.round(clamped * 1000) / 1000;
}

export function workbenchPrefsKey(scope: string): string {
  return `farmslot:workbench-prefs:v1:${scope}`;
}

/** Changes made before the owner was known, or that this browser refused to store, by owner. */
const unstored = new Map<string, Partial<WorkbenchPrefs>>();

/** What is not stored for this owner. Changes made before one was known go to the first to appear. */
function pendingPrefs(route: string, scope: string | undefined): Partial<WorkbenchPrefs> {
  const own = unstored.get(`${scope ?? ''} ${route}`);
  const early = scope ? unstored.get(` ${route}`) : undefined;
  if (!early) return own ?? {};
  unstored.delete(` ${route}`);
  const pending = { ...own, ...early };
  unstored.set(`${scope} ${route}`, pending);
  return pending;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The text last read and what it held: every render of a workbench asks for its sizes. */
let lastRead: { raw: string; routes: Record<string, unknown> } | undefined;

function readRoutes(scope: string): Record<string, unknown> {
  const raw = safeLsGet(workbenchPrefsKey(scope));
  if (!raw) return {};
  if (lastRead?.raw === raw) return lastRead.routes;
  let routes: Record<string, unknown> = {};
  try {
    const value: unknown = JSON.parse(raw);
    if (isRecord(value)) routes = value;
  } catch {
    // Browser-local convenience data: unreadable sizes count as never saved.
    routes = {};
  }
  lastRead = { raw, routes };
  return routes;
}

function entries<T>(value: unknown, keep: (item: unknown) => item is T): Record<string, T> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, T] => keep(entry[1])),
  );
}

function readPrefs(value: unknown): Partial<WorkbenchPrefs> {
  if (!isRecord(value)) return {};
  const dock = WORKBENCH_POSITIONS.find((position) => position === value.dock);
  const share = (name: 'side' | 'top' | 'split') =>
    typeof value[name] === 'number' ? { [name]: clampWorkbenchShare(value[name]) } : {};
  return {
    ...(dock && dock !== 'closed' ? { dock } : {}),
    ...share('side'),
    ...share('top'),
    ...share('split'),
    ...(isRecord(value.sizes)
      ? {
          sizes: entries(
            value.sizes,
            (size): size is number => typeof size === 'number' && size > 0,
          ),
        }
      : {}),
    ...(isRecord(value.choices)
      ? { choices: entries(value.choices, (choice) => typeof choice === 'string') }
      : {}),
  };
}

export function hasWorkbenchPrefs(route: string, scope: string): boolean {
  return isRecord(readRoutes(scope)[route]);
}

export function readWorkbenchPrefs(route: string, scope: string | undefined): WorkbenchPrefs {
  return {
    ...DEFAULT_WORKBENCH_PREFS,
    ...(scope ? readPrefs(readRoutes(scope)[route]) : {}),
    ...pendingPrefs(route, scope),
  };
}

/** False when the change lasts only until the page reloads. */
export function saveWorkbenchPrefs(
  route: string,
  changes: Partial<WorkbenchPrefs>,
  scope: string | undefined,
): boolean {
  const pending = { ...pendingPrefs(route, scope), ...changes };
  if (scope) {
    const routes = readRoutes(scope);
    const next = { ...readPrefs(routes[route]), ...pending };
    if (safeLsSet(workbenchPrefsKey(scope), JSON.stringify({ ...routes, [route]: next }))) {
      unstored.delete(`${scope} ${route}`);
      return true;
    }
  }
  unstored.set(`${scope ?? ''} ${route}`, pending);
  return false;
}
