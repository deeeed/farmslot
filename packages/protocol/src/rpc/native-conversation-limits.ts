export const NATIVE_CONVERSATION_LIMITS = {
  /** What a journal and a client keep of the live tail. */
  projectionRows: 400,
  projectionBytes: 832 * 1024,
  /** What a first open sends of that tail; `loadEarlier` pages the rest. */
  initialRows: 80,
  initialBytes: 96 * 1024,
  /** A safety cap: `projectionBytes` bounds the replay memory, `frameBytes` the replay itself. */
  replayEvents: 4096,
  frameBytes: 1024 * 1024,
  textBytes: 64 * 1024,
  flushMs: 50,
} as const;
