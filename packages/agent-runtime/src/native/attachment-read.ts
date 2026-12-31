import { closeSync, constants, openSync, readSync } from 'node:fs';

import {
  NATIVE_ATTACHMENT_CHUNK_BYTES,
  nativeAttachmentChunkCount,
  type NativeSessionAttachmentReadParams,
  type NativeSessionAttachmentReadResult,
  type NativeWorkerControlTarget,
} from '@farmslot/protocol';

import { expectedNativeAttachmentChunkBytes, type NativeAttachmentStore } from './attachments.js';

/** Which piece of which staged file a client asks for; a worker's file also needs its lease. */
export interface NativeAttachmentPiece extends Pick<
  NativeSessionAttachmentReadParams,
  'attachmentId' | 'chunkIndex'
> {
  worker?: Pick<NativeWorkerControlTarget, 'leaseId' | 'generation'>;
}

/**
 * One piece of a staged file for a preview. `resolveForSend` finds and checks the file, so a
 * client names only its attachment id; a link put in the file's place is not followed.
 */
export function readStagedAttachment(
  store: Pick<NativeAttachmentStore, 'resolveForSend'>,
  sessionId: string,
  { attachmentId, chunkIndex }: NativeAttachmentPiece,
): NativeSessionAttachmentReadResult {
  const [attachment] = store.resolveForSend(sessionId, [{ attachmentId }]);
  const { storedPath, sha256: _sha256, ...ref } = attachment!;
  const chunkCount = nativeAttachmentChunkCount(ref.byteLength);
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= chunkCount)
    throw new Error(`chunkIndex ${chunkIndex} is outside 0..${chunkCount - 1}`);
  const chunk = Buffer.alloc(expectedNativeAttachmentChunkBytes(ref.byteLength, chunkIndex));
  const fd = openSync(storedPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const read = readSync(fd, chunk, 0, chunk.length, chunkIndex * NATIVE_ATTACHMENT_CHUNK_BYTES);
    if (read !== chunk.length) throw new Error(`Staged attachment ${attachmentId} is incomplete`);
  } finally {
    closeSync(fd);
  }
  return { ...ref, chunkIndex, chunkCount, contentBase64: chunk.toString('base64') };
}
