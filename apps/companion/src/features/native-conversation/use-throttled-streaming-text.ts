import { useEffect, useRef, useState } from 'react';

export const STREAMING_MARKDOWN_THROTTLE_MS = 200;

interface ThrottleCommit {
  key: string | number;
  text: string;
}

/**
 * Leading+trailing throttle for an actively streaming markdown entry.
 *
 * - Settled entries (`streaming === false`) return `text` synchronously with zero delay or timers.
 * - While `streaming === true`, the first render commits immediately (leading edge) and subsequent
 *   rapid deltas coalesce to at most one update every `intervalMs` ms, with a trailing flush.
 * - Switching `resetKey` (FlashList cell recycling) resets synchronously so stale text never flashes.
 */
export function useThrottledStreamingText(
  text: string,
  streaming: boolean,
  resetKey: string | number,
  intervalMs = STREAMING_MARKDOWN_THROTTLE_MS,
): string {
  const [committed, setCommitted] = useState<ThrottleCommit>(() => ({ key: resetKey, text }));
  const lastCommittedAtRef = useRef<number>(streaming ? Date.now() : 0);
  const latestTextRef = useRef(text);
  latestTextRef.current = text;
  const latestKeyRef = useRef(resetKey);
  latestKeyRef.current = resetKey;
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    const clearPending = () => {
      if (timerRef.current !== undefined) {
        clearTimeout(timerRef.current);
        timerRef.current = undefined;
      }
    };

    if (!streaming) {
      clearPending();
      lastCommittedAtRef.current = 0;
      if (committed.key !== resetKey || committed.text !== text) {
        setCommitted({ key: resetKey, text });
      }
      return;
    }

    if (committed.key !== resetKey) {
      clearPending();
      lastCommittedAtRef.current = Date.now();
      setCommitted({ key: resetKey, text });
      return;
    }

    if (committed.text === text) {
      clearPending();
      return;
    }

    const elapsed = Date.now() - lastCommittedAtRef.current;
    if (elapsed >= intervalMs) {
      clearPending();
      lastCommittedAtRef.current = Date.now();
      setCommitted({ key: resetKey, text });
      return;
    }

    if (timerRef.current === undefined) {
      timerRef.current = setTimeout(() => {
        timerRef.current = undefined;
        lastCommittedAtRef.current = Date.now();
        setCommitted({ key: latestKeyRef.current, text: latestTextRef.current });
      }, intervalMs - elapsed);
    }
  }, [committed.key, committed.text, intervalMs, resetKey, streaming, text]);

  useEffect(
    () => () => {
      if (timerRef.current !== undefined) {
        clearTimeout(timerRef.current);
        timerRef.current = undefined;
      }
    },
    [],
  );

  if (!streaming || committed.key !== resetKey) {
    return text;
  }
  return committed.text;
}
