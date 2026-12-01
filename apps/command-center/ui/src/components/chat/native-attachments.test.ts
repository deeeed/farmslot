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
  bytesToBase64,
  uploadNativeAttachment,
  validateDraftAttachments,
} from './native-attachments.js';
import type { NativeSessionApi } from './native-workspace.js';

function makeFile(name: string, bytes: Uint8Array<ArrayBuffer>, type: string): File {
  return new File([bytes], name, { type });
}

describe('Command Center native-attachments', () => {
  it('validates files against runner/model multimodal capabilities and enforces caps', () => {
    const claudeCaps = nativeMultimodalCapabilities('claude', 'claude-opus-4-6');
    const img = makeFile('shot.png', new Uint8Array([1, 2, 3, 4]), 'image/png');
    const wav = makeFile('voice.wav', new Uint8Array([5, 6, 7, 8]), 'audio/wav');
    const pdf = makeFile('spec.pdf', new Uint8Array([9, 10]), 'application/pdf');
    const exe = makeFile('bad.exe', new Uint8Array([11, 12]), 'application/octet-stream');

    const result = validateDraftAttachments([img, wav, pdf, exe], 0, claudeCaps, {
      createPreviewUrl: () => 'blob:preview',
      createId: () => 'id-1',
    });
    assert.equal(result.accepted.length, 2);
    assert.equal(result.accepted[0]?.kind, 'image');
    assert.equal(result.accepted[0]?.previewUrl, 'blob:preview');
    assert.equal(result.accepted[1]?.kind, 'document');
    assert.equal(result.accepted[1]?.previewUrl, undefined);
    assert.equal(result.errors.length, 2);
    assert.match(result.errors[0]!, /Audio attachments are not supported/i);
    assert.match(result.errors[1]!, /Unsupported file type/i);

    const textOnlyCaps = nativeMultimodalCapabilities('pi', 'localsparks/deepseek-v4-flash', {
      attachments: [],
    });
    const blocked = validateDraftAttachments([img], 0, textOnlyCaps);
    assert.equal(blocked.accepted.length, 0);
    assert.match(blocked.errors[0]!, /does not advertise attachment support/i);

    const docOnlyPi = nativeMultimodalCapabilities('pi', 'localsparks/qwen3-coder', {
      attachments: ['document'],
    });
    const piImageBlocked = validateDraftAttachments([img], 0, docOnlyPi);
    assert.equal(piImageBlocked.accepted.length, 0);
    assert.match(piImageBlocked.errors[0]!, /Image attachments are not supported/i);

    const atCap = validateDraftAttachments([img], NATIVE_ATTACHMENT_MAX_COUNT, claudeCaps);
    assert.equal(atCap.accepted.length, 0);
    assert.match(atCap.errors[0]!, /At most/i);

    const hugeFile = {
      name: 'huge.png',
      type: 'image/png',
      size: NATIVE_ATTACHMENT_MAX_BYTES + 1,
    } as File;
    const tooLarge = validateDraftAttachments([hugeFile], 0, claudeCaps);
    assert.equal(tooLarge.accepted.length, 0);
    assert.match(tooLarge.errors[0]!, /limit/i);
  });

  it('chunks uploads and reports determinate progress over NATIVE_SESSION_ATTACHMENT_UPLOAD', async () => {
    const raw = new Uint8Array(NATIVE_ATTACHMENT_CHUNK_BYTES + 40);
    raw.fill(0x5a);
    const file = makeFile('capture.png', raw, 'image/png');
    const caps = nativeMultimodalCapabilities('antigravity', 'gemini-3-pro', {
      attachments: ['image', 'audio', 'document'],
    });
    const { accepted } = validateDraftAttachments([file], 0, caps, {
      createPreviewUrl: () => undefined,
      createId: () => 'att-chunk-test',
    });
    assert.equal(accepted.length, 1);

    const calls: NativeSessionAttachmentUploadParams[] = [];
    const progressValues: number[] = [];
    const api: NativeSessionApi = {
      async request<T>(method: string, params?: unknown): Promise<T> {
        assert.equal(method, Methods.NATIVE_SESSION_ATTACHMENT_UPLOAD);
        const p = params as NativeSessionAttachmentUploadParams;
        calls.push(p);
        const received = Math.min(p.byteLength, (p.chunkIndex + 1) * NATIVE_ATTACHMENT_CHUNK_BYTES);
        const res: NativeSessionAttachmentUploadResult = {
          attachmentId: p.attachmentId,
          complete: p.chunkIndex === p.chunkCount - 1,
          receivedBytes: received,
          byteLength: p.byteLength,
          filename: p.filename,
          mimeType: 'image/png',
          kind: 'image',
          ...(p.chunkIndex === p.chunkCount - 1 ? { sha256: 'abc123' } : {}),
        };
        return res as T;
      },
    };

    const ref = await uploadNativeAttachment(
      api,
      { sessionId: 'sess-1', executionNodeId: 'local' },
      accepted[0]!,
      (progress) => progressValues.push(progress),
    );

    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.chunkIndex, 0);
    assert.equal(calls[1]?.chunkIndex, 1);
    assert.equal(
      calls[0]?.contentBase64,
      bytesToBase64(raw.subarray(0, NATIVE_ATTACHMENT_CHUNK_BYTES)),
    );
    assert.equal(
      calls[1]?.contentBase64,
      bytesToBase64(raw.subarray(NATIVE_ATTACHMENT_CHUNK_BYTES)),
    );
    assert.equal(progressValues.length, 2);
    assert.ok(progressValues[0]! > 0 && progressValues[0]! < 1);
    assert.equal(progressValues[1], 1);
    assert.equal(ref.attachmentId, 'att-chunk-test');
    assert.equal(ref.sha256, 'abc123');
  });
});
