import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { nativeTimeline } from '../src/client-cache/native-history.js';
import {
  formatNativeAttachmentBytes,
  isNativeAttachmentMime,
  NATIVE_ATTACHMENT_CHUNK_BYTES,
  nativeAttachmentAcceptAttribute,
  nativeAttachmentChunkCount,
  nativeAttachmentExtension,
  nativeAttachmentKindForMime,
  nativeMultimodalCapabilities,
  nativeMultimodalSummary,
  normalizeNativeAttachmentMime,
  sanitizeNativeAttachmentFilename,
} from '../src/rpc/native-attachment.js';
import type { NativeSessionEvent } from '../src/rpc/native-session.js';

describe('native chat multimodal attachment contract', () => {
  it('validates and normalizes supported image, audio, and document MIME types', () => {
    assert.equal(isNativeAttachmentMime('image/png'), true);
    assert.equal(isNativeAttachmentMime('audio/wav'), true);
    assert.equal(isNativeAttachmentMime('application/pdf'), true);
    assert.equal(isNativeAttachmentMime('application/x-msdownload'), false);

    assert.equal(normalizeNativeAttachmentMime('image/jpg'), 'image/jpeg');
    assert.equal(normalizeNativeAttachmentMime('audio/mp3; charset=utf-8'), 'audio/mpeg');
    assert.equal(normalizeNativeAttachmentMime('audio/x-m4a'), 'audio/mp4');
    assert.equal(
      normalizeNativeAttachmentMime('application/octet-stream', 'notes.md'),
      'text/markdown',
    );
    assert.equal(normalizeNativeAttachmentMime('', 'voice.wav'), 'audio/wav');
    assert.equal(normalizeNativeAttachmentMime('application/octet-stream', 'malware.exe'), null);

    assert.equal(nativeAttachmentKindForMime('image/webp'), 'image');
    assert.equal(nativeAttachmentKindForMime('audio/flac'), 'audio');
    assert.equal(nativeAttachmentKindForMime('application/pdf'), 'document');
    assert.equal(nativeAttachmentExtension('audio/mp4'), 'm4a');
  });

  it('computes chunk counts, sanitizes filenames, and formats byte sizes', () => {
    assert.equal(nativeAttachmentChunkCount(1), 1);
    assert.equal(nativeAttachmentChunkCount(NATIVE_ATTACHMENT_CHUNK_BYTES), 1);
    assert.equal(nativeAttachmentChunkCount(NATIVE_ATTACHMENT_CHUNK_BYTES + 1), 2);

    assert.equal(
      sanitizeNativeAttachmentFilename('../../etc/passwd\n.png', 'image/png'),
      '.. .. etc passwd .png',
    );
    assert.equal(sanitizeNativeAttachmentFilename('   ', 'audio/wav'), 'attachment.wav');
    assert.equal(formatNativeAttachmentBytes(512), '512 B');
    assert.equal(formatNativeAttachmentBytes(2048), '2.0 KB');
    assert.equal(formatNativeAttachmentBytes(2.5 * 1024 * 1024), '2.5 MB');
  });

  it('treats session.capabilities.attachments as authoritative and fails closed when absent', () => {
    // Active session with full declared kinds (e.g. ACP advertising image + audio + document).
    const acpFull = nativeMultimodalCapabilities('antigravity', 'gemini-3-pro', {
      attachments: ['image', 'audio', 'document'],
    });
    assert.equal(acpFull.supported, true);
    assert.deepEqual(acpFull.kinds, ['image', 'audio', 'document']);

    // Active session declaring image + document (e.g. Claude, Codex, vision-capable Pi model).
    const visionSession = nativeMultimodalCapabilities('pi', 'anthropic/claude-sonnet-4-6', {
      attachments: ['image', 'document'],
    });
    assert.equal(visionSession.supported, true);
    assert.deepEqual(visionSession.kinds, ['image', 'document']);

    // Active session declaring document-only (e.g. local text-only Pi model or ACP without vision).
    const docOnlySession = nativeMultimodalCapabilities('pi', 'localsparks/qwen3-coder', {
      attachments: ['document'],
    });
    assert.equal(docOnlySession.supported, true);
    assert.deepEqual(docOnlySession.kinds, ['document']);

    // Active session with omitted or empty `capabilities.attachments` MUST fail closed.
    const sessionAbsent = nativeMultimodalCapabilities('claude', 'claude-opus-4-6', {});
    assert.equal(sessionAbsent.supported, false);
    assert.deepEqual(sessionAbsent.kinds, []);
    assert.match(sessionAbsent.reason ?? '', /does not advertise attachment support/i);

    const sessionDisabled = nativeMultimodalCapabilities('claude', 'claude-opus-4-6', {
      attachments: [],
    });
    assert.equal(sessionDisabled.supported, false);
    assert.deepEqual(sessionDisabled.kinds, []);

    // Launch-time hints (no active session yet): fixed-protocol adapters declare image + document;
    // dynamic runners (Pi/ACP) fail closed on vision/audio until live session capabilities arrive.
    const claudeLaunch = nativeMultimodalCapabilities('claude', 'claude-opus-4-6');
    assert.deepEqual(claudeLaunch.kinds, ['image', 'document']);

    const codexLaunch = nativeMultimodalCapabilities('codex', 'gpt-5.3-codex');
    assert.deepEqual(codexLaunch.kinds, ['image', 'document']);

    const piLaunch = nativeMultimodalCapabilities('pi', 'localsparks/unknown-model');
    assert.equal(piLaunch.supported, true);
    assert.deepEqual(piLaunch.kinds, ['document']);

    const unknownRunner = nativeMultimodalCapabilities('unknown-runner', 'any-model');
    assert.equal(unknownRunner.supported, false);
    assert.deepEqual(unknownRunner.kinds, []);

    assert.match(nativeMultimodalSummary(acpFull), /images, audio, and documents/);
    assert.match(nativeAttachmentAcceptAttribute(['image']), /image\/png/);
    assert.ok(!nativeAttachmentAcceptAttribute(['image']).includes('audio/'));
  });

  it('projects attachment-only user prompts in nativeTimeline and retains attachment metadata', () => {
    const events: NativeSessionEvent[] = [
      {
        sessionId: 'sess-1',
        sequence: 1,
        generation: 'gen-1',
        at: '2026-12-01T00:00:00.000Z',
        type: 'command.submitted',
        commandId: 'cmd-1',
        text: '',
        attachments: [
          {
            attachmentId: 'att-1',
            filename: 'screen.png',
            mimeType: 'image/png',
            kind: 'image',
            byteLength: 1024,
          },
        ],
      },
      {
        sessionId: 'sess-1',
        sequence: 2,
        generation: 'gen-1',
        at: '2026-12-01T00:00:01.000Z',
        type: 'command.accepted',
        commandId: 'cmd-1',
        text: 'Please inspect the attached file.',
      },
    ];
    const entries = nativeTimeline(events);
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.kind, 'user');
    assert.equal(entries[0]?.text, '');
    assert.equal(entries[0]?.event.attachments?.length, 1);
    assert.equal(entries[0]?.event.attachments?.[0]?.filename, 'screen.png');
  });
});
