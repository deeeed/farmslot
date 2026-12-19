import { useMemo, useRef } from 'react';

/** The journal sequence at the top of the list, outside React state: it changes on each scroll. */
export interface TranscriptPosition {
  read: () => number | undefined;
  subscribe: (listener: () => void) => () => void;
  set: (sequence: number | undefined) => void;
}

export function useTranscriptPosition(): TranscriptPosition {
  const current = useRef<number | undefined>(undefined);
  return useMemo(() => {
    const listeners = new Set<() => void>();
    return {
      read: () => current.current,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      set: (sequence) => {
        if (current.current === sequence) return;
        current.current = sequence;
        for (const listener of listeners) listener();
      },
    };
  }, []);
}
