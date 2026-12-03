import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import {
  NATIVE_ATTACHMENT_MAX_BYTES,
  NATIVE_ATTACHMENT_MAX_COUNT,
  nativeMultimodalCapabilities,
} from '@farmslot/protocol';

import { bytesToBase64, type PickedAttachmentPayload, utf8ToBase64 } from './native-attachments';
import {
  buildSharedDraftText,
  clearCopilotShares,
  COLD_START_SHARE_MAX_AGE_MS,
  enqueueCopilotShare,
  isEligibleColdStartShare,
  isManagedSharedCacheUri,
  MAX_QUEUED_COPILOT_SHARES,
  peekCopilotShares,
  pruneCopilotSharesForAuthority,
  removeCopilotShareById,
  resetCopilotShareIntakeForTests,
  stageSharedEntriesForComposer,
  subscribeCopilotShareQueue,
  takeCopilotShares,
} from './share-intake';

describe('Companion share-intake', () => {
  beforeEach(() => {
    resetCopilotShareIntakeForTests();
  });

  it('combines Android subject and text cleanly without duplicating subject', () => {
    assert.equal(
      buildSharedDraftText({ subject: 'Crash trace', text: 'TypeError in worker\r\nline 42' }),
      'Crash trace\nTypeError in worker\nline 42',
    );
    assert.equal(
      buildSharedDraftText({ subject: 'Crash trace', text: 'Crash trace: line 42' }),
      'Crash trace: line 42',
    );
    assert.equal(buildSharedDraftText({ subject: '   ', text: '  ' }), undefined);
    assert.equal(buildSharedDraftText({ text: 'abcdefghij' }, 6), 'abcde…');
  });

  it('deduplicates share IDs, scopes by authority epoch, and cleans evicted or stale cache files', () => {
    const deleted: string[] = [];
    const deleteFile = async (uri: string) => {
      deleted.push(uri);
    };

    let notifications = 0;
    const unsubscribe = subscribeCopilotShareQueue(() => {
      notifications += 1;
    });

    const first = enqueueCopilotShare(
      {
        id: 'share-1',
        action: 'android.intent.action.SEND',
        text: 'Inspect this screenshot',
        files: [
          {
            uri: 'file:///cache/farmslot-shared/1-screen.png',
            filename: 'screen.png',
            mimeType: 'image/png',
            byteLength: 128,
          },
        ],
        receivedAtMs: 1000,
      },
      '1',
      deleteFile,
    );
    assert.ok(first);
    assert.equal(notifications, 1);

    // Duplicate ID is ignored.
    const dup = enqueueCopilotShare(
      {
        id: 'share-1',
        action: 'android.intent.action.SEND',
        text: 'Inspect this screenshot',
        files: [],
        receivedAtMs: 1001,
      },
      '1',
      deleteFile,
    );
    assert.equal(dup, null);
    assert.equal(peekCopilotShares('1').length, 1);
    assert.equal(peekCopilotShares('2').length, 0);

    // Pruning for a new authority epoch drops epoch 1 and deletes its cached file.
    pruneCopilotSharesForAuthority('2', deleteFile);
    assert.equal(peekCopilotShares('1').length, 0);
    assert.deepEqual(deleted, ['file:///cache/farmslot-shared/1-screen.png']);

    // Queue caps at MAX_QUEUED_COPILOT_SHARES and cleans up evicted oldest entry files.
    for (let i = 0; i < MAX_QUEUED_COPILOT_SHARES + 1; i += 1) {
      enqueueCopilotShare(
        {
          id: `overflow-${i}`,
          action: 'android.intent.action.SEND',
          files: [
            {
              uri: `file:///cache/farmslot-shared/overflow-${i}.png`,
              filename: `overflow-${i}.png`,
              mimeType: 'image/png',
              byteLength: 64,
            },
          ],
          receivedAtMs: 2000 + i,
        },
        '2',
        deleteFile,
      );
    }
    assert.equal(peekCopilotShares('2').length, MAX_QUEUED_COPILOT_SHARES);
    assert.ok(deleted.includes('file:///cache/farmslot-shared/overflow-0.png'));

    const taken = takeCopilotShares('2');
    assert.equal(taken.length, MAX_QUEUED_COPILOT_SHARES);
    assert.equal(peekCopilotShares('2').length, 0);

    clearCopilotShares(deleteFile);
    unsubscribe();
  });

  it('stages shared screenshots, documents, and text into composer while cleaning temp files safely', async () => {
    const caps = nativeMultimodalCapabilities('claude', 'claude-opus-4-6', {
      attachments: ['image', 'document'],
    });
    const imgB64 = bytesToBase64(new Uint8Array([137, 80, 78, 71]));
    const docB64 = utf8ToBase64('{"ok":true}');

    const readUris: string[] = [];
    const deletedUris: string[] = [];
    const attached: PickedAttachmentPayload[] = [];
    const drafts: string[] = [];
    const notices: string[] = [];

    const entry = enqueueCopilotShare(
      {
        id: 'share-multi',
        action: 'android.intent.action.SEND_MULTIPLE',
        subject: 'Bug report',
        text: 'See screenshot and payload',
        files: [
          {
            uri: 'file:///cache/farmslot-shared/u1-shot.png',
            filename: 'shot.png',
            mimeType: 'image/png',
            byteLength: 4,
          },
          {
            uri: 'file:///cache/farmslot-shared/u2-log.json',
            filename: 'log.json',
            mimeType: 'application/json',
            byteLength: 11,
          },
          {
            uri: 'file:///cache/farmslot-shared/u3-huge.png',
            filename: 'huge.png',
            mimeType: 'image/png',
            byteLength: NATIVE_ATTACHMENT_MAX_BYTES + 1,
          },
        ],
        receivedAtMs: 3000,
      },
      '5',
    );
    assert.ok(entry);

    const drained = takeCopilotShares('5');
    const result = await stageSharedEntriesForComposer({
      entries: drained,
      capabilities: caps,
      existingAttachmentCount: 0,
      getFileSize: async () => null,
      readAsBase64: async (uri) => {
        readUris.push(uri);
        return uri.endsWith('.png') ? imgB64 : docB64;
      },
      deleteFile: async (uri) => {
        deletedUris.push(uri);
      },
      onAttach: (payload) => attached.push(payload),
      onApplyDraft: (text) => drafts.push(text),
      onNotice: (msg) => notices.push(msg),
    });

    assert.equal(result.attachedCount, 2);
    assert.equal(attached.length, 2);
    assert.equal(attached[0]?.filename, 'shot.png');
    assert.equal(attached[0]?.previewUri, 'file:///cache/farmslot-shared/u1-shot.png');
    assert.equal(attached[1]?.filename, 'log.json');
    assert.equal(attached[1]?.previewUri, undefined);

    // Oversized image must NEVER be read into base64 memory and must be deleted from cache.
    assert.ok(!readUris.includes('file:///cache/farmslot-shared/u3-huge.png'));
    assert.ok(deletedUris.includes('file:///cache/farmslot-shared/u3-huge.png'));
    // Non-image document cache copy is cleaned up immediately after base64 read; valid image preview is kept.
    assert.ok(deletedUris.includes('file:///cache/farmslot-shared/u2-log.json'));
    assert.ok(!deletedUris.includes('file:///cache/farmslot-shared/u1-shot.png'));

    assert.deepEqual(drafts, ['Bug report\nSee screenshot and payload']);
    assert.match(notices[0] ?? '', /huge\.png.*limit/i);
    assert.equal(isManagedSharedCacheUri('file:///cache/farmslot-shared/u1-shot.png'), true);
    assert.equal(isManagedSharedCacheUri('file:///cache/other/shot.png'), false);
  });

  it('respects remaining attachment slots and deletes skipped overflow cache files', async () => {
    const caps = nativeMultimodalCapabilities('claude', 'claude-opus-4-6', {
      attachments: ['image', 'document'],
    });
    const imgB64 = bytesToBase64(new Uint8Array([137, 80, 78, 71]));
    const deleted: string[] = [];
    const attached: PickedAttachmentPayload[] = [];
    const notices: string[] = [];

    const entry = enqueueCopilotShare(
      {
        id: 'share-slot-limit',
        action: 'android.intent.action.SEND_MULTIPLE',
        files: [
          {
            uri: 'file:///cache/farmslot-shared/a.png',
            filename: 'a.png',
            mimeType: 'image/png',
            byteLength: 4,
          },
          {
            uri: 'file:///cache/farmslot-shared/b.png',
            filename: 'b.png',
            mimeType: 'image/png',
            byteLength: 4,
          },
        ],
        receivedAtMs: 4000,
      },
      '7',
    );
    assert.ok(entry);

    await stageSharedEntriesForComposer({
      entries: takeCopilotShares('7'),
      capabilities: caps,
      existingAttachmentCount: NATIVE_ATTACHMENT_MAX_COUNT - 1,
      getFileSize: async () => 4,
      readAsBase64: async () => imgB64,
      deleteFile: async (uri) => {
        deleted.push(uri);
      },
      onAttach: (payload) => attached.push(payload),
      onApplyDraft: () => {},
      onNotice: (msg) => notices.push(msg),
    });

    assert.equal(attached.length, 1);
    assert.equal(attached[0]?.filename, 'a.png');
    assert.deepEqual(deleted, ['file:///cache/farmslot-shared/b.png']);
    assert.match(notices[0] ?? '', /At most 8 attachments/i);
  });

  it('retains unfinished entries when composer unmounts mid-read and gates stale cold-start shares', async () => {
    const nowMs = 1_000_000;
    assert.equal(
      isEligibleColdStartShare({ receivedAtMs: nowMs - 5_000 }, { authorityEpoch: 1, nowMs }),
      true,
    );
    assert.equal(
      isEligibleColdStartShare(
        { receivedAtMs: nowMs - COLD_START_SHARE_MAX_AGE_MS - 1 },
        { authorityEpoch: 1, nowMs },
      ),
      false,
    );
    assert.equal(
      isEligibleColdStartShare({ receivedAtMs: nowMs - 1_000 }, { authorityEpoch: 2, nowMs }),
      false,
    );

    const caps = nativeMultimodalCapabilities('claude', 'claude-opus-4-6', {
      attachments: ['image', 'document'],
    });
    const docB64 = utf8ToBase64('retained');
    const deleted: string[] = [];
    const attached: PickedAttachmentPayload[] = [];
    const drafts: string[] = [];

    enqueueCopilotShare(
      {
        id: 'share-unmount',
        action: 'android.intent.action.SEND',
        text: 'keep me queued',
        files: [
          {
            uri: 'file:///cache/farmslot-shared/retain.txt',
            filename: 'retain.txt',
            mimeType: 'text/plain',
            byteLength: 8,
          },
        ],
        receivedAtMs: nowMs,
      },
      '1',
    );

    let stillMounted = true;
    await stageSharedEntriesForComposer({
      entries: peekCopilotShares('1'),
      capabilities: caps,
      existingAttachmentCount: 0,
      getFileSize: async () => 8,
      readAsBase64: async () => {
        // Simulate composer unmount mid-read.
        stillMounted = false;
        return docB64;
      },
      deleteFile: async (uri) => {
        deleted.push(uri);
      },
      shouldContinue: () => stillMounted,
      onAttach: (payload) => attached.push(payload),
      onApplyDraft: (text) => drafts.push(text),
      onEntryAccepted: (id) => {
        removeCopilotShareById(id);
      },
    });

    // Entry must remain queued and its cache file untouched so the remounted composer can retry.
    assert.equal(attached.length, 0);
    assert.equal(drafts.length, 0);
    assert.equal(deleted.length, 0);
    assert.equal(peekCopilotShares('1').length, 1);

    // Retry once remounted: entry is accepted, removed from queue, and non-image cache file cleaned.
    stillMounted = true;
    await stageSharedEntriesForComposer({
      entries: peekCopilotShares('1'),
      capabilities: caps,
      existingAttachmentCount: 0,
      getFileSize: async () => 8,
      readAsBase64: async () => docB64,
      deleteFile: async (uri) => {
        deleted.push(uri);
      },
      shouldContinue: () => stillMounted,
      onAttach: (payload) => attached.push(payload),
      onApplyDraft: (text) => drafts.push(text),
      onEntryAccepted: (id) => {
        removeCopilotShareById(id);
      },
    });

    assert.equal(attached.length, 1);
    assert.deepEqual(drafts, ['keep me queued']);
    assert.equal(peekCopilotShares('1').length, 0);
    assert.deepEqual(deleted, ['file:///cache/farmslot-shared/retain.txt']);
  });
});
