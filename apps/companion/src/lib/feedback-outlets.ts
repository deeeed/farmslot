/**
 * Where toasts and confirmations render. A native `<Modal>` opens its own window, so anything drawn
 * in the root tree sits behind it; each open modal registers an outlet and the newest one draws.
 * The root outlet is the base: it draws only while no modal outlet is mounted.
 */
export interface FeedbackOutletRegistry {
  register(owner: symbol, options?: { base?: boolean }): () => void;
  getActive(): symbol | null;
  subscribe(listener: () => void): () => void;
}

export function createFeedbackOutletRegistry(onEmpty: () => void): FeedbackOutletRegistry {
  let outlets: readonly symbol[] = [];
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((listener) => listener());
  return {
    register(owner, options = {}) {
      outlets = options.base ? [owner, ...outlets] : [...outlets, owner];
      emit();
      return () => {
        outlets = outlets.filter((outlet) => outlet !== owner);
        emit();
        // Nothing can show a pending toast or answer a pending confirmation any more.
        if (outlets.length === 0) onEmpty();
      };
    },
    getActive: () => outlets.at(-1) ?? null,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
