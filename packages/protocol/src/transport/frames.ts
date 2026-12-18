// WebSocket frame types — shared between gateway and UI clients
// Follows the OpenClaw pattern: req/res/event frames

import type { ResourceReadStamp } from '../client-cache/keys.js';

import type { ResourceReadContext } from './observations.js';

export interface RequestFrame {
  type: 'req';
  id: string;
  method: string;
  params?: unknown;
  /** Optional experimental observed-read contract; never authorizes a mutation. */
  resourceRead?: ResourceReadContext;
}

export interface ResponseFrame {
  type: 'res';
  id: string;
  ok: boolean;
  payload?: unknown;
  /** Sampled before the cacheable read, independently of its domain payload. */
  resourceState?: ResourceReadStamp;
  error?: {
    code: string;
    message: string;
    /** Exact next command(s) that resolve THIS error (teach-the-escape). */
    userAction?: string;
    details?: unknown;
  };
}

export interface EventFrame {
  type: 'event';
  event: string;
  payload?: unknown;
  seq?: number;
}

export type Frame = RequestFrame | ResponseFrame | EventFrame;

// Binary frame magic bytes for screen capture relay
export const NODE_FRAME_MAGIC = 0xaf; // node -> gateway
export const UI_FRAME_MAGIC = 0xdf; // gateway -> UI
// v2 envelopes (ADR-081) — codec in ./stream-frame-v2.ts
export { NODE_FRAME_V2_MAGIC, STREAM_FRAME_V2_MAGIC } from './stream-frame-v2.js';

export function isRequest(f: Frame): f is RequestFrame {
  return f.type === 'req';
}
export function isResponse(f: Frame): f is ResponseFrame {
  return f.type === 'res';
}
export function isEvent(f: Frame): f is EventFrame {
  return f.type === 'event';
}
