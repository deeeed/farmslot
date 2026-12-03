import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  Methods,
  NATIVE_ATTACHMENT_CHUNK_BYTES,
  NATIVE_ATTACHMENT_MAX_BYTES,
  NATIVE_ATTACHMENT_MAX_COUNT,
  nativeMultimodalCapabilities,
  type NativeSessionAttachmentUploadParams,
  type NativeSessionAttachmentUploadResult,
} from '@farmslot/protocol';

import {
  base64ToBytes,
  bytesToBase64,
  createCompanionDraftAttachment,
  inferPickedFilename,
  pruneSentAttachmentPreviews,
  readAndDeleteRecordedAudio,
  readPickedAttachmentAsset,
  remainingAttachmentSlots,
  stopAndDeleteRecording,
  stripDataUriPrefix,
  supportedMimeTypesForCapabilities,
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

  it('validates attachments against session capabilities without duplicating base64 in previewUri', () => {
    const claudeCaps = nativeMultimodalCapabilities('claude', 'claude-opus-4-6', {
      attachments: ['image', 'document'],
    });
    const imgB64 = bytesToBase64(new Uint8Array([137, 80, 78, 71]));
    const ok = createCompanionDraftAttachment({
      filename: 'clipboard.png',
      mimeType: 'image/png',
      base64: imgB64,
      previewUri: 'file:///cache/farmslot-att-1.png',
      existingCount: 0,
      capabilities: claudeCaps,
      attachmentId: 'mob-1',
    });
    assert.equal(ok.error, undefined);
    assert.equal(ok.attachment?.kind, 'image');
    assert.equal(ok.attachment?.previewUri, 'file:///cache/farmslot-att-1.png');

    // Without an explicit file:// URI, previewUri stays undefined instead of duplicating base64.
    const noDup = createCompanionDraftAttachment({
      filename: 'clipboard2.png',
      mimeType: 'image/png',
      base64: imgB64,
      existingCount: 0,
      capabilities: claudeCaps,
      attachmentId: 'mob-2',
    });
    assert.equal(noDup.attachment?.previewUri, undefined);

    const audioRejected = createCompanionDraftAttachment({
      filename: 'clip.wav',
      mimeType: 'audio/wav',
      base64: bytesToBase64(new Uint8Array([1, 2, 3, 4])),
      existingCount: 0,
      capabilities: claudeCaps,
    });
    assert.match(audioRejected.error ?? '', /Audio attachments are not supported/i);

    const textOnlyCaps = nativeMultimodalCapabilities('pi', 'localsparks/deepseek-v4-flash', {
      attachments: [],
    });
    const blocked = createCompanionDraftAttachment({
      filename: 'notes.md',
      mimeType: 'text/markdown',
      base64: utf8ToBase64('# hi'),
      existingCount: 0,
      capabilities: textOnlyCaps,
    });
    assert.match(blocked.error ?? '', /does not advertise attachment support/i);
  });

  it('bounds sent preview URIs, ignores data URIs, and cleans up recorded temp audio files', async () => {
    const pruned = pruneSentAttachmentPreviews(
      { a1: 'file:///a1.png', a2: 'file:///a2.png' },
      { a3: 'file:///a3.png', bad: 'data:image/png;base64,AAAA' },
      2,
    );
    assert.deepEqual(pruned, { a2: 'file:///a2.png', a3: 'file:///a3.png' });

    const deleted: string[] = [];
    await stopAndDeleteRecording(
      { stopRecording: async () => ({ fileUri: 'file:///tmp/rec-1.wav' }) },
      async (uri) => {
        deleted.push(uri);
      },
    );
    assert.deepEqual(deleted, ['file:///tmp/rec-1.wav']);

    const readDeleted: string[] = [];
    const readResult = await readAndDeleteRecordedAudio(
      'file:///tmp/rec-2.wav',
      async () => 'UklGRg==',
      async (uri) => {
        readDeleted.push(uri);
      },
    );
    assert.equal(readResult, 'UklGRg==');
    assert.deepEqual(readDeleted, ['file:///tmp/rec-2.wav']);

    const failDeleted: string[] = [];
    await assert.rejects(
      readAndDeleteRecordedAudio(
        'file:///tmp/rec-3.wav',
        async () => {
          throw new Error('disk read failed');
        },
        async (uri) => {
          failDeleted.push(uri);
        },
      ),
      /disk read failed/,
    );
    assert.deepEqual(failDeleted, ['file:///tmp/rec-3.wav']);
  });

  it('uploads multi-chunk attachments cleanly over NATIVE_SESSION_ATTACHMENT_UPLOAD', async () => {
    const raw = new Uint8Array(NATIVE_ATTACHMENT_CHUNK_BYTES + 24);
    for (let i = 0; i < raw.length; i += 1) raw[i] = i & 0xff;

    const caps = nativeMultimodalCapabilities('antigravity', 'gemini-3-pro', {
      attachments: ['image', 'audio', 'document'],
    });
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
      {
        request: async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
          assert.equal(method, Methods.NATIVE_SESSION_ATTACHMENT_UPLOAD);
          const p = params as unknown as NativeSessionAttachmentUploadParams;
          calls.push(p);
          const res: NativeSessionAttachmentUploadResult = {
            attachmentId: p.attachmentId,
            complete: p.chunkIndex === p.chunkCount - 1,
            receivedBytes: Math.min(
              p.byteLength,
              (p.chunkIndex + 1) * NATIVE_ATTACHMENT_CHUNK_BYTES,
            ),
            byteLength: p.byteLength,
            filename: p.filename,
            mimeType: 'audio/wav',
            kind: 'audio',
            ...(p.chunkIndex === p.chunkCount - 1 ? { sha256: 'deadbeef' } : {}),
          };
          return res as T;
        },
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

  it('computes document picker MIME types, remaining slots, and picked filenames cleanly', () => {
    const imgDocCaps = nativeMultimodalCapabilities('claude', 'claude-opus-4-6', {
      attachments: ['image', 'document'],
    });
    const mimes = supportedMimeTypesForCapabilities(imgDocCaps);
    assert.ok(mimes.includes('image/png'));
    assert.ok(mimes.includes('application/pdf'));
    assert.ok(mimes.includes('application/json'));
    assert.ok(mimes.includes('text/*'));
    assert.ok(!mimes.includes('audio/wav'));

    const unsupported = nativeMultimodalCapabilities('pi', 'model', { attachments: [] });
    assert.deepEqual(supportedMimeTypesForCapabilities(unsupported), []);

    assert.equal(remainingAttachmentSlots(0), NATIVE_ATTACHMENT_MAX_COUNT);
    assert.equal(remainingAttachmentSlots(3), NATIVE_ATTACHMENT_MAX_COUNT - 3);
    assert.equal(remainingAttachmentSlots(NATIVE_ATTACHMENT_MAX_COUNT + 2), 0);

    assert.equal(
      inferPickedFilename({
        fileName: 'Screenshot 2026.png',
        uri: 'file:///cache/random-id',
        mimeType: 'image/png',
        fallbackPrefix: 'photo',
      }),
      'Screenshot 2026.png',
    );
    assert.equal(
      inferPickedFilename({
        fileName: null,
        uri: 'file:///cache/build%20log.txt?v=1',
        mimeType: 'text/plain',
        fallbackPrefix: 'file',
      }),
      'build log.txt',
    );
    assert.equal(
      inferPickedFilename({
        fileName: '',
        uri: 'content://media/picker/1234',
        mimeType: 'image/jpeg',
        fallbackPrefix: 'photo',
        nowMs: 12345,
      }),
      'photo-12345.jpg',
    );
  });

  it('validates picked file size before base64-reading and cleans up non-image cache temp files', async () => {
    const caps = nativeMultimodalCapabilities('claude', 'claude-opus-4-6', {
      attachments: ['image', 'document'],
    });
    const readCalls: string[] = [];
    const deleted: string[] = [];

    // Reject oversized file before readAsBase64 runs.
    const tooBig = await readPickedAttachmentAsset({
      uri: 'file:///cache/huge.pdf',
      fileName: 'huge.pdf',
      mimeType: 'application/pdf',
      byteLength: NATIVE_ATTACHMENT_MAX_BYTES + 1024,
      fallbackPrefix: 'file',
      capabilities: caps,
      deleteNonImageTempFile: true,
      getFileSize: async () => NATIVE_ATTACHMENT_MAX_BYTES + 1024,
      readAsBase64: async (uri) => {
        readCalls.push(uri);
        return 'AAAA';
      },
      deleteFile: async (uri) => {
        deleted.push(uri);
      },
    });
    assert.match(tooBig.error ?? '', /limit/i);
    assert.equal(readCalls.length, 0);
    assert.deepEqual(deleted, ['file:///cache/huge.pdf']);

    // Check fallback getFileSize when asset.size is omitted.
    const tooBigFromStat = await readPickedAttachmentAsset({
      uri: 'file:///cache/huge2.pdf',
      fileName: 'huge2.pdf',
      mimeType: 'application/pdf',
      byteLength: undefined,
      fallbackPrefix: 'file',
      capabilities: caps,
      deleteNonImageTempFile: true,
      getFileSize: async () => NATIVE_ATTACHMENT_MAX_BYTES + 1,
      readAsBase64: async (uri) => {
        readCalls.push(uri);
        return 'AAAA';
      },
      deleteFile: async (uri) => {
        deleted.push(uri);
      },
    });
    assert.match(tooBigFromStat.error ?? '', /limit/i);
    assert.equal(readCalls.length, 0);
    assert.deepEqual(deleted, ['file:///cache/huge.pdf', 'file:///cache/huge2.pdf']);

    // Valid non-image document reads base64 and cleans up copied cache temp file.
    const docOutcome = await readPickedAttachmentAsset({
      uri: 'file:///cache/report.md',
      fileName: 'report.md',
      mimeType: 'text/markdown',
      byteLength: 10,
      fallbackPrefix: 'file',
      capabilities: caps,
      deleteNonImageTempFile: true,
      getFileSize: async () => 10,
      readAsBase64: async (uri) => {
        readCalls.push(uri);
        return utf8ToBase64('# hello md');
      },
      deleteFile: async (uri) => {
        deleted.push(uri);
      },
    });
    assert.equal(docOutcome.error, undefined);
    assert.equal(docOutcome.payload?.filename, 'report.md');
    assert.equal(docOutcome.payload?.mimeType, 'text/markdown');
    assert.equal(docOutcome.payload?.previewUri, undefined);
    assert.ok(deleted.includes('file:///cache/report.md'));

    // Valid image keeps lightweight previewUri and does not delete preview cache file.
    const imgOutcome = await readPickedAttachmentAsset({
      uri: 'file:///cache/screen.png',
      fileName: 'screen.png',
      mimeType: 'image/png',
      byteLength: 4,
      fallbackPrefix: 'photo',
      capabilities: caps,
      deleteNonImageTempFile: true,
      getFileSize: async () => 4,
      readAsBase64: async (uri) => {
        readCalls.push(uri);
        return bytesToBase64(new Uint8Array([137, 80, 78, 71]));
      },
      deleteFile: async (uri) => {
        deleted.push(uri);
      },
    });
    assert.equal(imgOutcome.error, undefined);
    assert.equal(imgOutcome.payload?.previewUri, 'file:///cache/screen.png');
    assert.ok(!deleted.includes('file:///cache/screen.png'));
  });
});
