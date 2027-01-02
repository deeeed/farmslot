import { WebSocket } from 'ws';

import type { ResponseFrame } from '@farmslot/protocol';
import type { ResourceReadStamp } from '@farmslot/protocol/client-cache';

import { recordGatewayResponse } from '../observability/performance.js';

import { type OutboundSocket, sendOutboundFrame } from './outbound-queue.js';
import { resultSendOptions } from './wire-secrets.js';

/** Replies to one request. `method` decides whether the reply may enter the compression window. */
export function sendResponse(
  ws: OutboundSocket,
  id: string,
  ok: boolean,
  payload?: unknown,
  error?: NonNullable<ResponseFrame['error']>,
  resourceState?: ResourceReadStamp,
  method = '',
): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  const frame: ResponseFrame = { type: 'res', id, ok };
  if (ok) {
    frame.payload = payload;
    if (resourceState) frame.resourceState = resourceState;
  } else frame.error = error;
  const serialized = JSON.stringify(frame);
  recordGatewayResponse(Buffer.byteLength(serialized), ok);
  sendOutboundFrame(ws, 'control', serialized, resultSendOptions(method));
}
