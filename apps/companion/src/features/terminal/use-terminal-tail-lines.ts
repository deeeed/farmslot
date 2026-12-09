import { type MutableRefObject, useCallback, useEffect, useRef, useState } from 'react';

import { appendTerminalTailText, terminalTailLinesFromText } from '../../lib/terminal-tail';

const TERMINAL_TAIL_FLUSH_MS = 100;

/**
 * Maintains the bounded terminal text tail in a ref and only derives ANSI-stripped React lines
 * on a coalesced cadence while History mode is active — keeping live xterm mode free of
 * per-chunk regex work and full-screen re-renders.
 */
export function useTerminalTailLines(
  active: boolean,
  maxChars: number,
  maxLines: number,
): {
  lines: string[];
  tailTextRef: MutableRefObject<string>;
  appendChunk: (chunk: string) => void;
  resetLines: (visibleLines: string[]) => void;
} {
  const [lines, setLines] = useState<string[]>([]);
  const tailTextRef = useRef('');
  const activeRef = useRef(active);
  const dirtyRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flush = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (!dirtyRef.current || !activeRef.current) return;
    dirtyRef.current = false;
    setLines(terminalTailLinesFromText(tailTextRef.current, maxLines));
  }, [maxLines]);

  useEffect(() => {
    activeRef.current = active;
    if (active && dirtyRef.current) {
      flush();
    }
  }, [active, flush]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    },
    [],
  );

  const appendChunk = useCallback(
    (chunk: string) => {
      if (!chunk) return;
      tailTextRef.current = appendTerminalTailText(tailTextRef.current, chunk, maxChars);
      dirtyRef.current = true;
      if (!activeRef.current) return;
      if (timerRef.current === null) {
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          flush();
        }, TERMINAL_TAIL_FLUSH_MS);
      }
    },
    [flush, maxChars],
  );

  const resetLines = useCallback((visibleLines: string[]) => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    tailTextRef.current = visibleLines.join('\n');
    dirtyRef.current = false;
    setLines(visibleLines);
  }, []);

  return { lines, tailTextRef, appendChunk, resetLines };
}
