import { decodeNodeFrame } from '@farmslot/capabilities/screen-frame';
import { decodeNodeFrameV2, NODE_FRAME_V2_MAGIC } from '@farmslot/protocol';

import { ingestNodeFrame, ingestNodeFrameV2 } from './screen-session.js';

/** One binary frame from a node, in either envelope. */
export function handleNodeBinaryFrame(raw: Buffer, source: unknown): void {
  // Envelopes decoded by the shared codecs — the same source of truth the node encodes with.
  if (raw[0] === NODE_FRAME_V2_MAGIC) {
    const frame = decodeNodeFrameV2(raw);
    if (frame) ingestNodeFrameV2(frame, source);
    return;
  }
  const decoded = decodeNodeFrame(raw);
  if (!decoded) return;
  const { slotId, payload, keyFrame, width, height } = decoded;
  ingestNodeFrame(slotId, payload, keyFrame, width, height, source);
}
