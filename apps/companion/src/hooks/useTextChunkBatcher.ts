import { useEffect, useRef } from 'react';

import { TextChunkBatcher } from '../lib/stream-chunk-batcher';

/** React hook owning a `TextChunkBatcher` whose pending timer clears on unmount. */
export function useTextChunkBatcher(
  onFlush: (text: string) => void,
  windowMs: number,
  leadingEdge = false,
): TextChunkBatcher {
  const onFlushRef = useRef(onFlush);
  onFlushRef.current = onFlush;
  const batcherRef = useRef<TextChunkBatcher | null>(null);
  if (!batcherRef.current) {
    batcherRef.current = new TextChunkBatcher(
      (chunk) => onFlushRef.current(chunk),
      windowMs,
      leadingEdge,
    );
  }
  useEffect(() => () => batcherRef.current?.clear(), []);
  return batcherRef.current;
}
