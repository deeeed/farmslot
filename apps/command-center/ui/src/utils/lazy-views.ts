export type LazyViewState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'loaded' }
  | { status: 'error'; error: string };

export interface LazyViewEntry {
  readonly label: string;
  readonly tagName?: string;
  readonly load: () => Promise<unknown>;
}

export type LazyViewListener<K extends string> = (key: K, state: LazyViewState) => void;

export interface LazyViewRegistry<K extends string> {
  getState(key: K): LazyViewState;
  getLabel(key: K): string;
  load(key: K): Promise<boolean>;
  ensure(key: K): Promise<void>;
  retry(key: K): Promise<boolean>;
  subscribe(listener: LazyViewListener<K>): () => void;
  resetForTests(): void;
}

const IDLE_STATE: LazyViewState = Object.freeze({ status: 'idle' });
const LOADING_STATE: LazyViewState = Object.freeze({ status: 'loading' });
const LOADED_STATE: LazyViewState = Object.freeze({ status: 'loaded' });

function isCustomElementDefined(tagName: string | undefined): boolean {
  if (!tagName) return false;
  return typeof customElements !== 'undefined' && Boolean(customElements.get(tagName));
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

/**
 * Idempotent lazy module/custom-element loader with promise deduplication,
 * error surfacing + retry, and host subscription notifications.
 */
export function createLazyViewRegistry<K extends string>(
  entries: Record<K, LazyViewEntry>,
): LazyViewRegistry<K> {
  const states = new Map<K, LazyViewState>();
  const inflight = new Map<K, Promise<boolean>>();
  const listeners = new Set<LazyViewListener<K>>();

  const notify = (key: K, next: LazyViewState): void => {
    for (const listener of listeners) {
      listener(key, next);
    }
  };

  const getState = (key: K): LazyViewState => {
    const existing = states.get(key);
    if (existing?.status === 'loaded') return existing;
    if (isCustomElementDefined(entries[key].tagName)) {
      states.set(key, LOADED_STATE);
      return LOADED_STATE;
    }
    return existing ?? IDLE_STATE;
  };

  const getLabel = (key: K): string => entries[key].label;

  const load = (key: K): Promise<boolean> => {
    if (getState(key).status === 'loaded') return Promise.resolve(true);
    const existingPromise = inflight.get(key);
    if (existingPromise) return existingPromise;

    states.set(key, LOADING_STATE);
    notify(key, LOADING_STATE);

    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve(entries[key].load());
    } catch (error: unknown) {
      pending = Promise.reject(error);
    }

    const promise = pending.then(
      () => {
        inflight.delete(key);
        states.set(key, LOADED_STATE);
        notify(key, LOADED_STATE);
        return true;
      },
      (error: unknown) => {
        inflight.delete(key);
        const failed: LazyViewState = { status: 'error', error: errorMessageOf(error) };
        states.set(key, failed);
        notify(key, failed);
        return false;
      },
    );

    inflight.set(key, promise);
    return promise;
  };

  const ensure = async (key: K): Promise<void> => {
    const ok = await load(key);
    if (!ok) {
      const current = getState(key);
      const message =
        current.status === 'error' ? current.error : `Failed to load ${getLabel(key)}`;
      throw new Error(message);
    }
  };

  const retry = (key: K): Promise<boolean> => {
    if (states.get(key)?.status === 'error') {
      states.delete(key);
    }
    return load(key);
  };

  const subscribe = (listener: LazyViewListener<K>): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const resetForTests = (): void => {
    states.clear();
    inflight.clear();
    listeners.clear();
  };

  return {
    getState,
    getLabel,
    load,
    ensure,
    retry,
    subscribe,
    resetForTests,
  };
}
