// Browser localStorage accessors. Sandboxed/private-mode browsers can expose
// the global (or even throw on property access) — call sites that want
// best-effort persistence use safeLs* helpers, while callers that explicitly
// report or recover from storage failures use browserLocalStorage.

export interface BrowserStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function requireLocalStorage(): Storage {
  if (typeof localStorage === 'undefined') {
    throw new Error('Browser localStorage is unavailable.');
  }
  return localStorage;
}

export function getBrowserLocalStorage(): BrowserStorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export const browserLocalStorage: BrowserStorageLike = {
  getItem(key: string): string | null {
    return requireLocalStorage().getItem(key);
  },
  setItem(key: string, value: string): void {
    requireLocalStorage().setItem(key, value);
  },
  removeItem(key: string): void {
    requireLocalStorage().removeItem(key);
  },
};

export function safeLsGet(key: string): string | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function safeLsSet(key: string, value: string): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function safeLsRemove(key: string): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function safeLsKeys(prefix: string): string[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    return Array.from({ length: localStorage.length }, (_, index) =>
      localStorage.key(index),
    ).filter((key): key is string => key?.startsWith(prefix) ?? false);
  } catch {
    return [];
  }
}
