import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  Methods,
  NATIVE_ATTACHMENT_CHUNK_BYTES,
  nativeMultimodalCapabilities,
  type NativeSessionAttachmentUploadParams,
  type NativeSessionAttachmentUploadResult,
} from '@farmslot/protocol';

import {
  base64ToBytes,
  bytesToBase64,
  createCompanionDraftAttachment,
  stripDataUriPrefix,
  uploadCompanionAttachment,
  utf8ToBase64,
} from './native-attachments';

describe('Companion native-attachments', () => {
  it('round-trips pure-JS base64 encoding/decoding and strips data URI prefixes', () => {
    const sample = new Uint8Array([0, 1, 2, 127, 128, 254, 255, 42]);
    const b64 = bytesToBase64(sample);
    assert.deepEqual(base64ToBytes(b64), sample);

    const stripped = stripDataUriPrefix(`data:image/png;base64,${b64}`);
    assert.equal(stripped.mimeType, 'image/png');
    assert.equal(stripped.base64, b64);

    const noteB64 = utf8ToBase64('Hello multimodal chat');
    assert.equal(new TextDecoder().decode(base64ToBytes(noteB64)), 'Hello multimodal chat');
  });

  it('validates attachments against runner/model capabilities', () => {
    const claudeCaps = nativeMultimodalCapabilities('claude', 'claude-opus-4-6');
    const imgB64 = bytesToBase64(new Uint8Array([137, 80, 78, 71]));
    const ok = createCompanionDraftAttachment({
      filename: 'clipboard.png',
      mimeType: 'image/png',
      base64: imgB64,
      existingCount: 0,
      capabilities: claudeCaps,
      attachmentId: 'mob-1',
    });
    assert.equal(ok.error, undefined);
    assert.equal(ok.attachment?.kind, 'image');
    assert.equal(ok.attachment?.previewUri, `data:image/png;base64,${imgB64}`);

    const audioRejected = createCompanionDraftAttachment({
      filename: 'clip.wav',
      mimeType: 'audio/wav',
      base64: bytesToBase64(new Uint8Array([1, 2, 3, 4])),
      existingCount: 0,
      capabilities: claudeCaps,
    });
    assert.match(audioRejected.error ?? '', /Audio attachments are not supported/i);

    const textOnlyCaps = nativeMultimodalCapabilities('pi', 'localsparks/deepseek-v4-flash');
    const blocked = createCompanionDraftAttachment({
      filename: 'notes.md',
      mimeType: 'text/markdown',
      base64: utf8ToBase64('# hi'),
      existingCount: 0,
      capabilities: textOnlyCaps,
    });
    assert.match(blocked.error ?? '', /text-only/i);
  });

  it('uploads multi-chunk attachments cleanly over NATIVE_SESSION_ATTACHMENT_UPLOAD', async () => {
    const raw = new Uint8Array(NATIVE_ATTACHMENT_CHUNK_BYTES + 24);
    for (let i = 0; i < raw.length; i += 1) raw[i] = i & 0xff;

    const caps = nativeMultimodalCapabilities('antigravity', 'gemini-3-pro');
    const created = createCompanionDraftAttachment({
      filename: 'recording.wav',
      mimeType: 'audio/wav',
      base64: bytesToBase64(raw),
      existingCount: 0,
      capabilities: caps,
      attachmentId: 'mob-chunk-1',
    });
    assert.ok(created.attachment);

    const calls: NativeSessionAttachmentUploadParams[] = [];
    const progress: number[] = [];
    const ref = await uploadCompanionAttachment(
      async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
        assert.equal(method, Methods.NATIVE_SESSION_ATTACHMENT_UPLOAD);
        const p = params as unknown as NativeSessionAttachmentUploadParams;
        calls.push(p);
        const res: NativeSessionAttachmentUploadResult = {
          attachmentId: p.attachmentId,
          complete: p.chunkIndex === p.chunkCount - 1,
          receivedBytes: Math.min(p.byteLength, (p.chunkIndex + 1) * NATIVE_ATTACHMENT_CHUNK_BYTES),
          byteLength: p.byteLength,
          filename: p.filename,
          mimeType: 'audio/wav',
          kind: 'audio',
          ...(p.chunkIndex === p.chunkCount - 1 ? { sha256: 'deadbeef' } : {}),
        };
        return res as T;
      },
      { sessionId: 'sess-mobile', executionNodeId: 'local' },
      created.attachment,
      (value) => progress.push(value),
    );

    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.chunkCount, 2);
    assert.equal(progress.at(-1), 1);
    assert.equal(ref.kind, 'audio');
    assert.equal(ref.sha256, 'deadbeef');
  });
});
