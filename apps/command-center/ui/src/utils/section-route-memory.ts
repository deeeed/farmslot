import { normalizeShellHashPath, type ShellRoute } from '../components/app-shell-nav-model.js';

import { isRunInventoryHash } from './run-inventory-hash.js';
import type { BrowserStorageLike } from './storage.js';
import { buildHash, parseHashRoute } from './url-state.js';

const STORAGE_KEY_PREFIX = 'farmslot:section-route-memory:v1:';

export const TOP_LEVEL_SECTIONS: ReadonlySet<ShellRoute> = new Set<ShellRoute>([
  'home',
  'copilot',
  'fleet',
  'terminal',
  'devices',
  'dispatch',
  'plan',
  'roadmap',
  'backlog',
  'work-graphs',
  'runs',
  'prs',
  'decisions',
  'drops',
  'intelligence',
  'analytics',
  'evals',
  'finetune',
  'config',
  'doctor',
]);

/** Map any Command Center hash route to its owning top-level sidebar section. */
export function sectionForHash(hash: string): ShellRoute | null {
  const { route } = parseHashRoute(hash);
  if (!route) return null;
  // The run inventory lives at `#sessions?kind=run` but has its own sidebar entry.
  if (isRunInventoryHash(hash)) return 'runs';
  const normalized = normalizeShellHashPath(route);
  if (TOP_LEVEL_SECTIONS.has(normalized as ShellRoute)) return normalized as ShellRoute;
  if (normalized === 'clipboard') return 'drops';
  if (normalized === 'violations') return 'intelligence';
  if (
    normalized === 'runs/compare' ||
    normalized.startsWith('run/') ||
    normalized.startsWith('family/')
  ) {
    return 'runs';
  }
  if (normalized.startsWith('slot/')) return 'fleet';
  if (normalized.startsWith('config/')) return 'config';
  if (normalized.startsWith('terminal/')) return 'terminal';
  return null;
}

/**
 * Strip shell-global params (`projects`, `machines`, `panels=sidebar`, `sidebarWidth`)
 * and transient markers (`sharedView`, `setting`) so remembered section hashes never overwrite
 * current global filters or sidebar state, or highlight an old setting, when restored later.
 */
export function stripShellGlobalParams(hash: string): string {
  const { route, params } = parseHashRoute(hash);
  params.delete('projects');
  params.delete('machines');
  params.delete('sidebarWidth');
  params.delete('sharedView');
  params.delete('setting');
  if (params.has('panels')) {
    const keptPanels = params
      .getAll('panels')
      .flatMap((entry) => entry.split(','))
      .filter((entry) => entry !== '' && entry !== 'sidebar' && entry !== '!sidebar');
    params.delete('panels');
    if (keptPanels.length > 0) params.set('panels', keptPanels.join(','));
  }
  return buildHash(route, params);
}

function getBrowserSessionStorage(): BrowserStorageLike | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}

function defaultScope(): string {
  try {
    return typeof location !== 'undefined' && location.origin ? location.origin : 'default';
  } catch {
    return 'default';
  }
}

function parseStoredEntries(raw: string | null): Map<ShellRoute, string> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const entries = new Map<ShellRoute, string>();
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        TOP_LEVEL_SECTIONS.has(key as ShellRoute) &&
        typeof value === 'string' &&
        value.startsWith('#') &&
        sectionForHash(value) === key
      ) {
        entries.set(key as ShellRoute, stripShellGlobalParams(value));
      }
    }
    return entries;
  } catch {
    return null;
  }
}

export interface SectionRouteMemoryOptions {
  storage?: BrowserStorageLike | null;
  resolveScope?: () => string;
}

export class SectionRouteMemory {
  private readonly fallback = new Map<string, Map<ShellRoute, string>>();
  private readonly customStorage?: BrowserStorageLike | null;
  private readonly hasCustomStorage: boolean;
  private readonly resolveScopeFn: () => string;

  constructor(options: SectionRouteMemoryOptions = {}) {
    this.hasCustomStorage = 'storage' in options;
    this.customStorage = options.storage;
    this.resolveScopeFn = options.resolveScope ?? defaultScope;
  }

  private getStorage(): BrowserStorageLike | null {
    return this.hasCustomStorage ? (this.customStorage ?? null) : getBrowserSessionStorage();
  }

  private scopeKey(scope?: string): string {
    const normalized = (scope ?? this.resolveScopeFn()).trim() || 'default';
    return `${STORAGE_KEY_PREFIX}${normalized}`;
  }

  private readMap(scope?: string): Map<ShellRoute, string> {
    const key = this.scopeKey(scope);
    const storage = this.getStorage();
    if (storage) {
      try {
        const stored = parseStoredEntries(storage.getItem(key));
        if (stored) {
          this.fallback.set(key, new Map(stored));
          return stored;
        }
        return new Map();
      } catch {
        return new Map(this.fallback.get(key) ?? []);
      }
    }
    return new Map(this.fallback.get(key) ?? []);
  }

  private persistToStorage(
    storage: BrowserStorageLike,
    key: string,
    entries: Map<ShellRoute, string>,
  ): boolean {
    try {
      if (entries.size === 0) storage.removeItem(key);
      else storage.setItem(key, JSON.stringify(Object.fromEntries(entries)));
      return true;
    } catch {
      return false;
    }
  }

  private writeMap(entries: Map<ShellRoute, string>, scope?: string): void {
    const key = this.scopeKey(scope);
    if (entries.size === 0) this.fallback.delete(key);
    else this.fallback.set(key, new Map(entries));
    const storage = this.getStorage();
    if (storage) this.persistToStorage(storage, key, entries);
  }

  /** Record the current hash as the last visited state for its top-level section. */
  record(hash: string, scope?: string): void {
    const section = sectionForHash(hash);
    if (!section) return;
    const cleaned = stripShellGlobalParams(hash);
    const entries = this.readMap(scope);
    if (cleaned === `#${section}`) {
      if (!entries.has(section)) return;
      entries.delete(section);
    } else {
      if (entries.get(section) === cleaned) return;
      entries.set(section, cleaned);
    }
    this.writeMap(entries, scope);
  }

  get(section: ShellRoute, scope?: string): string | null {
    return this.readMap(scope).get(section) ?? null;
  }

  clear(section: ShellRoute, scope?: string): void {
    const entries = this.readMap(scope);
    if (!entries.has(section)) return;
    entries.delete(section);
    this.writeMap(entries, scope);
  }

  clearAll(scope?: string): void {
    this.writeMap(new Map(), scope);
  }

  /**
   * Resolve the destination hash for a sidebar click on `targetSection`:
   * - Switching from another section restores its remembered hash (if any).
   * - Re-clicking the already-active section resets to clean `#<targetSection>` and clears memory
   *   when `commitReset` is true (primary click).
   */
  resolveSidebarTarget(
    targetSection: ShellRoute,
    currentHash: string,
    options: { scope?: string; commitReset?: boolean } = {},
  ): string {
    const currentSection = sectionForHash(currentHash);
    if (currentSection === targetSection) {
      if (options.commitReset !== false) this.clear(targetSection, options.scope);
      return `#${targetSection}`;
    }
    return this.get(targetSection, options.scope) ?? `#${targetSection}`;
  }
}

export const sectionRouteMemory = new SectionRouteMemory();
