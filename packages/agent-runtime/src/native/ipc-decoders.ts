import {
  NATIVE_ATTACHMENT_MAX_COUNT,
  NATIVE_QUEUED_EDIT_MAX_BYTES,
  type NativeChatAttachmentInput,
} from '@farmslot/protocol';

import type { NativeAttachmentChunkPayload } from './attachments.js';

export const NATIVE_QUEUED_STEER_ALL_MAX_IDS = 100;

function objectValue(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected IPC object');
  return value as Record<string, unknown>;
}

function nonemptyString(p: Record<string, unknown>, key: string): string {
  if (typeof p[key] !== 'string' || !p[key].trim()) throw new Error(`Invalid IPC ${key}`);
  return p[key];
}

export function decodeAttachmentInputs(value: unknown): NativeChatAttachmentInput[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > NATIVE_ATTACHMENT_MAX_COUNT)
    throw new Error('Invalid IPC attachments');
  if (value.length === 0) return undefined;
  return value.map((item) => {
    const entry = objectValue(item);
    return { attachmentId: nonemptyString(entry, 'attachmentId') };
  });
}

export function decodeAttachmentChunk(value: unknown): NativeAttachmentChunkPayload {
  const entry = objectValue(value);
  if (
    typeof entry.filename !== 'string' ||
    typeof entry.mimeType !== 'string' ||
    typeof entry.byteLength !== 'number' ||
    typeof entry.chunkIndex !== 'number' ||
    typeof entry.chunkCount !== 'number' ||
    typeof entry.contentBase64 !== 'string'
  )
    throw new Error('Invalid IPC attachment chunk');
  return {
    attachmentId: nonemptyString(entry, 'attachmentId'),
    filename: entry.filename,
    mimeType: entry.mimeType,
    byteLength: entry.byteLength,
    chunkIndex: entry.chunkIndex,
    chunkCount: entry.chunkCount,
    contentBase64: entry.contentBase64,
  };
}

export function decodeQueuedEditText(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw Object.assign(new Error('Queued message text must be a nonempty string'), {
      code: 'INVALID_PARAMS',
    });
  }
  if (Buffer.byteLength(value, 'utf8') > NATIVE_QUEUED_EDIT_MAX_BYTES) {
    throw Object.assign(
      new Error(`Queued message text exceeds ${NATIVE_QUEUED_EDIT_MAX_BYTES} bytes`),
      { code: 'INVALID_PARAMS' },
    );
  }
  return value;
}

export function decodeSteerAllCommandIds(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length > NATIVE_QUEUED_STEER_ALL_MAX_IDS ||
    !value.every((entry) => typeof entry === 'string' && entry.trim().length > 0)
  ) {
    throw Object.assign(
      new Error(
        `commandIds must be an array of up to ${NATIVE_QUEUED_STEER_ALL_MAX_IDS} nonempty strings`,
      ),
      { code: 'INVALID_PARAMS' },
    );
  }
  return value as string[];
}

export function decodeQueuedOrLifecycleRequest(
  method: unknown,
  owner: string,
  id: string,
  p: Record<string, unknown>,
) {
  if (method === 'cancelCommand') {
    return {
      method: 'cancelCommand' as const,
      owner,
      id,
      commandId: nonemptyString(p, 'commandId'),
    };
  }
  if (method === 'editQueued') {
    return {
      method: 'editQueued' as const,
      owner,
      id,
      commandId: nonemptyString(p, 'commandId'),
      text: decodeQueuedEditText(p.text),
    };
  }
  if (method === 'steerAllQueued') {
    const commandIds = decodeSteerAllCommandIds(p.commandIds);
    return { method: 'steerAllQueued' as const, owner, id, ...(commandIds ? { commandIds } : {}) };
  }
  if (method === 'interrupt') return { method: 'interrupt' as const, owner, id };
  if (method === 'close') {
    if (p.ifIdle !== undefined && typeof p.ifIdle !== 'boolean') {
      throw new Error('Invalid native close ifIdle flag');
    }
    return { method: 'close' as const, owner, id, ...(p.ifIdle ? { ifIdle: true } : {}) };
  }
  return undefined;
}
