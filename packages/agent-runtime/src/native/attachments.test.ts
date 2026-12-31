import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  Methods,
  NATIVE_ATTACHMENT_CHUNK_BYTES,
  NATIVE_ATTACHMENT_MAX_BYTES,
  nativeAttachmentChunkCount,
} from '@farmslot/protocol';

import {
  buildAcpPromptBlocks,
  buildClaudeUserContent,
  buildCodexTurnInput,
  buildPiPromptPayload,
} from './attachment-delivery.js';
import { readStagedAttachment } from './attachment-read.js';
import { NativeAttachmentStore } from './attachments.js';
import type { NativeSessionClient } from './client.js';
import { decodeRequest } from './ipc.js';
import { piDeclaredAttachments } from './pi.js';
import { routeNativeSession } from './service.js';

const tempDirs: string[] = [];

function createTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fs-native-att-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('NativeAttachmentStore', () => {
  it('stages single and multi-chunk uploads with 0600 permissions and safe hashed filenames', () => {
    const root = createTempRoot();
    const store = new NativeAttachmentStore(root);
    const bytes = Buffer.alloc(NATIVE_ATTACHMENT_CHUNK_BYTES + 128, 0x42);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
    const chunkCount = nativeAttachmentChunkCount(bytes.byteLength);
    assert.equal(chunkCount, 2);

    const first = store.uploadChunk('sess-1', {
      attachmentId: 'att-multi-1',
      filename: '../../escape/photo.png',
      mimeType: 'image/png',
      byteLength: bytes.byteLength,
      chunkIndex: 0,
      chunkCount,
      contentBase64: bytes.subarray(0, NATIVE_ATTACHMENT_CHUNK_BYTES).toString('base64'),
    });
    assert.equal(first.complete, false);
    assert.equal(first.receivedBytes, NATIVE_ATTACHMENT_CHUNK_BYTES);

    const second = store.uploadChunk('sess-1', {
      attachmentId: 'att-multi-1',
      filename: '../../escape/photo.png',
      mimeType: 'image/png',
      byteLength: bytes.byteLength,
      chunkIndex: 1,
      chunkCount,
      contentBase64: bytes.subarray(NATIVE_ATTACHMENT_CHUNK_BYTES).toString('base64'),
    });
    assert.equal(second.complete, true);
    assert.equal(second.receivedBytes, bytes.byteLength);
    assert.equal(second.kind, 'image');
    assert.match(second.storedName ?? '', /^att-[0-9a-f]{24}\.png$/);
    assert.ok(second.sha256 && second.sha256.length === 64);

    const resolved = store.resolveForSend('sess-1', [{ attachmentId: 'att-multi-1' }]);
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0]?.byteLength, bytes.byteLength);
    assert.equal(resolved[0]?.mimeType, 'image/png');
    assert.equal(resolved[0]?.filename, '.. .. escape photo.png');
    assert.ok(resolved[0]!.storedPath.startsWith(join(root, 'attachments', 'sess-1')));

    const mode = statSync(resolved[0]!.storedPath).mode & 0o777;
    assert.equal(mode, 0o600);

    // Cleanup on session close removes staged files.
    store.cleanupSession('sess-1');
    assert.equal(existsSync(resolved[0]!.storedPath), false);
    assert.throws(
      () => store.resolveForSend('sess-1', [{ attachmentId: 'att-multi-1' }]),
      /missing/i,
    );
  });

  it('rejects unsupported MIME types, oversized payloads, bad chunk sizes, and cross-session refs', () => {
    const root = createTempRoot();
    const store = new NativeAttachmentStore(root);

    assert.throws(
      () =>
        store.uploadChunk('sess-1', {
          attachmentId: 'att-bad-mime',
          filename: 'script.sh',
          mimeType: 'application/x-sh',
          byteLength: 4,
          chunkIndex: 0,
          chunkCount: 1,
          contentBase64: Buffer.from('echo').toString('base64'),
        }),
      /Unsupported attachment type/i,
    );

    assert.throws(
      () =>
        store.uploadChunk('sess-1', {
          attachmentId: 'att-huge',
          filename: 'big.png',
          mimeType: 'image/png',
          byteLength: NATIVE_ATTACHMENT_MAX_BYTES + 1,
          chunkIndex: 0,
          chunkCount: 1,
          contentBase64: Buffer.from('x').toString('base64'),
        }),
      /maximum allowed size/i,
    );

    assert.throws(
      () =>
        store.uploadChunk('sess-1', {
          attachmentId: 'att-mismatch',
          filename: 'doc.txt',
          mimeType: 'text/plain',
          byteLength: 10,
          chunkIndex: 0,
          chunkCount: 1,
          contentBase64: Buffer.from('short').toString('base64'),
        }),
      /decoded to 5 bytes, expected 10/i,
    );

    // Stage in sess-1; sess-2 must not be able to reference it.
    const data = Buffer.from('hello world');
    store.uploadChunk('sess-1', {
      attachmentId: 'att-isolated',
      filename: 'note.txt',
      mimeType: 'text/plain',
      byteLength: data.byteLength,
      chunkIndex: 0,
      chunkCount: 1,
      contentBase64: data.toString('base64'),
    });
    assert.throws(
      () => store.resolveForSend('sess-2', [{ attachmentId: 'att-isolated' }]),
      /missing/i,
    );
  });

  it('reads a staged file back in pieces, to its own session and by attachment id only', () => {
    const root = createTempRoot();
    const store = new NativeAttachmentStore(root);
    const bytes = Buffer.alloc(NATIVE_ATTACHMENT_CHUNK_BYTES + 128, 0x42);
    const upload = (chunkIndex: number) => {
      const start = chunkIndex * NATIVE_ATTACHMENT_CHUNK_BYTES;
      return store.uploadChunk('sess-1', {
        attachmentId: 'att-read',
        filename: 'notes.txt',
        mimeType: 'text/plain',
        byteLength: bytes.byteLength,
        chunkIndex,
        chunkCount: 2,
        contentBase64: bytes
          .subarray(start, start + NATIVE_ATTACHMENT_CHUNK_BYTES)
          .toString('base64'),
      });
    };
    upload(0);
    assert.throws(
      () => readStagedAttachment(store, 'sess-1', { attachmentId: 'att-read', chunkIndex: 0 }),
      /missing or expired/,
    );
    upload(1);

    const pieces = [0, 1].map((index) =>
      readStagedAttachment(store, 'sess-1', { attachmentId: 'att-read', chunkIndex: index }),
    );
    assert.deepEqual(
      Buffer.concat(pieces.map((piece) => Buffer.from(piece.contentBase64, 'base64'))),
      bytes,
    );
    const { contentBase64: _content, ...described } = pieces[1]!;
    assert.deepEqual(described, {
      attachmentId: 'att-read',
      filename: 'notes.txt',
      mimeType: 'text/plain',
      kind: 'document',
      byteLength: bytes.byteLength,
      chunkIndex: 1,
      chunkCount: 2,
    });

    for (const index of [-1, 2, 0.5, Number.NaN])
      assert.throws(
        () =>
          readStagedAttachment(store, 'sess-1', { attachmentId: 'att-read', chunkIndex: index }),
        /outside 0\.\.1/,
      );
    assert.throws(
      () => readStagedAttachment(store, 'sess-2', { attachmentId: 'att-read', chunkIndex: 0 }),
      /missing or expired/,
    );
    assert.throws(
      () => readStagedAttachment(store, '../sess-1', { attachmentId: 'att-read', chunkIndex: 0 }),
      /Invalid session ID/,
    );
    assert.throws(
      () =>
        readStagedAttachment(store, 'sess-1', { attachmentId: '../../host.json', chunkIndex: 0 }),
      /missing or expired/,
    );

    // A link of the right size in the file's place is refused, not followed.
    const dir = store.sessionDirectory('sess-1');
    const stored = join(dir, readdirSync(dir).find((name) => name.endsWith('.txt'))!);
    const outside = join(root, 'outside');
    writeFileSync(outside, bytes);
    rmSync(stored);
    symlinkSync(outside, stored);
    assert.throws(
      () => readStagedAttachment(store, 'sess-1', { attachmentId: 'att-read', chunkIndex: 0 }),
      { code: 'ELOOP' },
    );
  });

  it('validates PNG, JPEG, GIF, WebP, and PDF magic bytes before staging', () => {
    const root = createTempRoot();
    const store = new NativeAttachmentStore(root);
    const bogus = Buffer.from('not actually a binary image or pdf');

    for (const [mimeType, filename, pattern] of [
      ['image/png', 'fake.png', /valid PNG header/i],
      ['image/jpeg', 'fake.jpg', /valid JPEG header/i],
      ['image/gif', 'fake.gif', /valid GIF header/i],
      ['image/webp', 'fake.webp', /valid WebP header/i],
      ['application/pdf', 'fake.pdf', /valid PDF header/i],
    ] as const) {
      assert.throws(
        () =>
          store.uploadChunk('sess-magic', {
            attachmentId: `bad-${filename}`,
            filename,
            mimeType,
            byteLength: bogus.byteLength,
            chunkIndex: 0,
            chunkCount: 1,
            contentBase64: bogus.toString('base64'),
          }),
        pattern,
      );
    }

    for (const [mimeType, filename, bytes] of [
      ['image/png', 'ok.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
      ['image/jpeg', 'ok.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])],
      ['image/gif', 'ok.gif', Buffer.from('GIF89a\x01\x00')],
      ['image/webp', 'ok.webp', Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ')],
      ['application/pdf', 'ok.pdf', Buffer.from('%PDF-1.7\n')],
    ] as const) {
      const result = store.uploadChunk('sess-magic', {
        attachmentId: `ok-${filename}`,
        filename,
        mimeType,
        byteLength: bytes.byteLength,
        chunkIndex: 0,
        chunkCount: 1,
        contentBase64: bytes.toString('base64'),
      });
      assert.equal(result.complete, true);
    }
  });

  it('enforces per-session staged byte cap and sweeps orphaned session directories', () => {
    const root = createTempRoot();
    const store = new NativeAttachmentStore(root, { maxSessionStagedBytes: 32 });
    const twenty = Buffer.alloc(20, 0x61); // 'aaaa...'

    const first = store.uploadChunk('sess-cap', {
      attachmentId: 'a1',
      filename: 'one.txt',
      mimeType: 'text/plain',
      byteLength: twenty.byteLength,
      chunkIndex: 0,
      chunkCount: 1,
      contentBase64: twenty.toString('base64'),
    });
    assert.equal(first.complete, true);

    // Re-uploading the same attachmentId overwrites rather than double-counting.
    const overwrite = store.uploadChunk('sess-cap', {
      attachmentId: 'a1',
      filename: 'one.txt',
      mimeType: 'text/plain',
      byteLength: twenty.byteLength,
      chunkIndex: 0,
      chunkCount: 1,
      contentBase64: twenty.toString('base64'),
    });
    assert.equal(overwrite.reused, true);

    // Adding a second 20-byte file exceeds the 32-byte per-session cap.
    assert.throws(
      () =>
        store.uploadChunk('sess-cap', {
          attachmentId: 'a2',
          filename: 'two.txt',
          mimeType: 'text/plain',
          byteLength: twenty.byteLength,
          chunkIndex: 0,
          chunkCount: 1,
          contentBase64: twenty.toString('base64'),
        }),
      /Session staged attachment limit/i,
    );

    // Startup sweep removes orphaned sessions not in the active set and preserves active ones.
    store.uploadChunk('sess-orphan', {
      attachmentId: 'o1',
      filename: 'old.txt',
      mimeType: 'text/plain',
      byteLength: 5,
      chunkIndex: 0,
      chunkCount: 1,
      contentBase64: Buffer.from('stale').toString('base64'),
    });
    const removed = store.sweepStaleSessions(new Set(['sess-cap']));
    assert.deepEqual(removed, ['sess-orphan']);
    assert.equal(existsSync(store.sessionDirectory('sess-orphan')), false);
    assert.equal(existsSync(store.sessionDirectory('sess-cap')), true);
  });
});

describe('runner multimodal delivery builders', () => {
  it('builds native content blocks for Claude, Codex, Pi, and ACP runners', () => {
    const root = createTempRoot();
    const store = new NativeAttachmentStore(root);
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const wavBytes = Buffer.from('RIFF....WAVE');
    const mdBytes = Buffer.from('# Design Notes\nHello');

    store.uploadChunk('sess-1', {
      attachmentId: 'img-1',
      filename: 'ui.png',
      mimeType: 'image/png',
      byteLength: pngBytes.byteLength,
      chunkIndex: 0,
      chunkCount: 1,
      contentBase64: pngBytes.toString('base64'),
    });
    store.uploadChunk('sess-1', {
      attachmentId: 'aud-1',
      filename: 'voice.wav',
      mimeType: 'audio/wav',
      byteLength: wavBytes.byteLength,
      chunkIndex: 0,
      chunkCount: 1,
      contentBase64: wavBytes.toString('base64'),
    });
    store.uploadChunk('sess-1', {
      attachmentId: 'doc-1',
      filename: 'notes.md',
      mimeType: 'text/markdown',
      byteLength: mdBytes.byteLength,
      chunkIndex: 0,
      chunkCount: 1,
      contentBase64: mdBytes.toString('base64'),
    });

    const attachments = store.resolveForSend('sess-1', [
      { attachmentId: 'img-1' },
      { attachmentId: 'aud-1' },
      { attachmentId: 'doc-1' },
    ]);

    const claude = buildClaudeUserContent('', attachments);
    assert.ok(Array.isArray(claude.content));
    assert.equal(claude.content[0]?.type, 'image');
    assert.ok(claude.correlationText.includes('# Design Notes'));
    assert.ok(claude.correlationText.includes('Please inspect the attached files.'));

    const codex = buildCodexTurnInput('Check this', attachments);
    assert.equal(codex[0]?.type, 'localImage');
    assert.equal(codex[0]?.path, attachments[0]?.storedPath);
    assert.equal(codex[1]?.type, 'text');
    assert.ok(String(codex[1]?.text).includes('Check this'));
    assert.ok(String(codex[1]?.text).includes('# Design Notes'));

    const pi = buildPiPromptPayload('Review', attachments);
    assert.equal(pi.images?.length, 1);
    assert.equal(pi.images?.[0]?.mimeType, 'image/png');
    assert.ok(pi.message.includes('voice.wav'));
    assert.ok(pi.message.includes('Review'));

    const acp = buildAcpPromptBlocks('Listen and inspect', attachments, {
      image: true,
      audio: true,
      embeddedContext: true,
    });
    assert.equal(acp[0]?.type, 'image');
    assert.equal(acp[1]?.type, 'audio');
    assert.equal(acp[2]?.type, 'resource');
    assert.equal(acp[3]?.type, 'text');
    assert.equal(acp[3]?.text, 'Listen and inspect');

    // Per ACP spec, promptCapabilities booleans are opt-in: empty `{}` must NOT emit
    // image, audio, or resource blocks — only a text block with staged path references.
    const acpUnadvertised = buildAcpPromptBlocks('Check files', attachments, {});
    assert.equal(acpUnadvertised.length, 1);
    assert.equal(acpUnadvertised[0]?.type, 'text');
    assert.ok(String(acpUnadvertised[0]?.text).includes('ui.png'));
    assert.ok(String(acpUnadvertised[0]?.text).includes('voice.wav'));
    assert.ok(String(acpUnadvertised[0]?.text).includes('notes.md'));
    assert.ok(String(acpUnadvertised[0]?.text).includes('Check files'));
  });

  it('derives Pi attachment capabilities from reported model metadata and fails closed on vision', () => {
    assert.deepEqual(piDeclaredAttachments({ provider: 'localsparks', id: 'qwen3-coder' }), [
      'document',
    ]);
    assert.deepEqual(
      piDeclaredAttachments({ provider: 'localsparks', id: 'glm-5', input: ['text'] }),
      ['document'],
    );
    assert.deepEqual(
      piDeclaredAttachments({
        provider: 'anthropic',
        id: 'claude-sonnet-4-6',
        input: ['text', 'image'],
      }),
      ['image', 'document'],
    );
    assert.deepEqual(
      piDeclaredAttachments({
        provider: 'google',
        id: 'gemini-2.5-pro',
        input: ['text', 'image', 'audio'],
      }),
      ['image', 'audio', 'document'],
    );
  });
});

describe('IPC and routeNativeSession attachment validation', () => {
  it('decodes attachment upload and attachment-only send IPC requests', () => {
    const upload = decodeRequest({
      method: 'uploadAttachment',
      owner: 'owner-1',
      id: 'sess-1',
      attachment: {
        attachmentId: 'att-1',
        filename: 'shot.png',
        mimeType: 'image/png',
        byteLength: 4,
        chunkIndex: 0,
        chunkCount: 1,
        contentBase64: Buffer.from('abcd').toString('base64'),
      },
    });
    assert.equal(upload.method, 'uploadAttachment');

    const send = decodeRequest({
      method: 'send',
      owner: 'owner-1',
      id: 'sess-1',
      commandId: 'cmd-1',
      text: '',
      attachments: [{ attachmentId: 'att-1' }],
    });
    assert.equal(send.method, 'send');
    if (send.method === 'send') {
      assert.equal(send.text, '');
      assert.deepEqual(send.attachments, [{ attachmentId: 'att-1' }]);
    }

    assert.throws(
      () =>
        decodeRequest({
          method: 'send',
          owner: 'owner-1',
          id: 'sess-1',
          commandId: 'cmd-2',
          text: '   ',
        }),
      /Invalid IPC text/i,
    );
  });

  it('routes NATIVE_SESSION_ATTACHMENT_UPLOAD and attachment-only NATIVE_SESSION_SEND', async () => {
    const calls: Array<{ kind: string; args: unknown[] }> = [];
    const stubClient = {
      executionNodeId: 'local',
      async uploadAttachment(...args: unknown[]) {
        calls.push({ kind: 'uploadAttachment', args });
        return {
          attachmentId: 'att-1',
          complete: true,
          receivedBytes: 4,
          byteLength: 4,
          filename: 'shot.png',
          mimeType: 'image/png',
          kind: 'image',
        };
      },
      async send(...args: unknown[]) {
        calls.push({ kind: 'send', args });
        return { commandId: 'cmd-1', submitted: true, accepted: true, state: 'accepted' };
      },
    } as unknown as NativeSessionClient;

    const uploadResult = await routeNativeSession(
      stubClient,
      'owner-1',
      Methods.NATIVE_SESSION_ATTACHMENT_UPLOAD,
      {
        sessionId: 'sess-1',
        attachmentId: 'att-1',
        filename: 'shot.png',
        mimeType: 'image/png',
        byteLength: 4,
        chunkIndex: 0,
        chunkCount: 1,
        contentBase64: Buffer.from('abcd').toString('base64'),
      },
    );
    assert.equal((uploadResult as { complete: boolean }).complete, true);

    await routeNativeSession(stubClient, 'owner-1', Methods.NATIVE_SESSION_SEND, {
      sessionId: 'sess-1',
      commandId: 'cmd-1',
      text: '',
      attachments: [{ attachmentId: 'att-1' }],
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.kind, 'uploadAttachment');
    assert.equal(calls[1]?.kind, 'send');
    assert.deepEqual(calls[1]?.args[4], [{ attachmentId: 'att-1' }]);

    await assert.rejects(
      routeNativeSession(stubClient, 'owner-1', Methods.NATIVE_SESSION_SEND, {
        sessionId: 'sess-1',
        commandId: 'cmd-2',
        text: '',
      }),
      /text must be a nonempty string unless attachments are included/i,
    );
  });
});
