import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { test } from 'node:test';

import {
  Methods,
  type NativeSessionAttachmentUploadParams,
  type NativeSessionInfo,
} from '@farmslot/protocol';

import type { NativeSessionViewState } from './native-session-view/native-session-view-state.js';
import type { DraftNativeAttachment } from './native-attachments.js';
import {
  bindDraftAttachments,
  discardDraftAttachments,
  draftAttachmentsKey,
  putDraftAttachments,
  readDraftAttachments,
  releaseDraftAttachments,
  restoreDraftAttachments,
  unbindDraftAttachments,
} from './native-draft-attachments-store.js';

// Node lacks the page address and localStorage, which the composer modules read.
const stored = new Map<string, string>();
Object.assign(globalThis, {
  window: new EventTarget(),
  location: { protocol: 'http:', hostname: 'localhost', hash: '#native' },
  localStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  },
});

// lit picks its server build only when it loads before `document` exists; the gateway client then
// needs the event target.
await import('lit');
Object.assign(globalThis, { document: new EventTarget() });

const { addDraftFiles, removeDraftAttachment } =
  await import('./native-session-view/native-session-view-card-attachment-effects.js');
const { sendNativeMessage } =
  await import('./native-session-view/native-session-view-composer-effects.js');
const { runSessionAction } =
  await import('./native-session-view/native-session-view-action-effects.js');

const png = (name: string) =>
  new File([new Uint8Array([137, 80, 78, 71])], name, { type: 'image/png' });
const live = (item: DraftNativeAttachment | undefined) =>
  Boolean(item?.previewUrl && resolveObjectURL(item.previewUrl));

interface Upload {
  params: NativeSessionAttachmentUploadParams;
  finish(): void;
}

/** A view of `sessionId` over an API whose uploads finish on demand. */
function view(sessionId: string) {
  const uploads: Upload[] = [];
  const calls: string[] = [];
  const fail = new Set<string>();
  const host = {
    selectedId: sessionId,
    selectedNodeId: 'local',
    session: {
      id: sessionId,
      executionNodeId: 'local',
      runner: 'claude',
      generation: 1,
      state: 'idle',
      capabilities: { attachments: ['image'] },
    } as unknown as NativeSessionInfo,
    draft: '',
    draftAttachments: [],
    newSessionAttachments: [],
    sentAttachmentPreviews: new Map<string, string>(),
    isConnected: true,
    connected: true,
    inputAllowed: true,
    canSend: true,
    busy: false,
    error: '',
    revision: 1,
    key: (suffix: string) => `farm:${suffix}`,
    sessionKey: (suffix: string) => `farm:${suffix}`,
    schedule: () => undefined,
    deliver: async () => undefined,
    api: {
      request: (method: string, params: NativeSessionAttachmentUploadParams) => {
        calls.push(method);
        if (fail.has(method)) return Promise.reject(new Error(`${method} refused`));
        if (method !== Methods.NATIVE_SESSION_ATTACHMENT_UPLOAD) return Promise.resolve({});
        return new Promise((resolve) => {
          uploads.push({
            params,
            finish: () =>
              resolve({
                ...params,
                kind: 'image',
                receivedBytes: params.byteLength,
                complete: true,
              }),
          });
        });
      },
    },
  } as unknown as NativeSessionViewState;
  bindDraftAttachments(host);
  return { host, uploads, calls, fail };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

async function attach(target: ReturnType<typeof view>, name: string) {
  addDraftFiles(target.host, [png(name)], false);
  await settle();
  target.uploads.at(-1)!.finish();
  await settle();
  return target.host.draftAttachments.at(-1)!;
}

function open(host: NativeSessionViewState, sessionId: string) {
  host.revision += 1;
  host.selectedId = sessionId;
  restoreDraftAttachments(host);
}

test('an uploaded image keeps its ref and live preview across a route change', async () => {
  const before = view('route');
  const attached = await attach(before, 'shot.png');
  assert.equal(attached.status, 'uploaded');
  unbindDraftAttachments(before.host);

  const after = view('route');
  assert.deepEqual(after.host.draftAttachments, [attached]);
  assert.equal(after.host.draftAttachments[0]!.ref?.filename, 'shot.png');
  assert.ok(live(attached), 'unmounting must not revoke the preview');
});

test('switching sessions shows each session only its own attachments', async () => {
  const target = view('switch-a');
  const attached = await attach(target, 'a.png');
  open(target.host, 'switch-b');
  assert.deepEqual(target.host.draftAttachments, []);
  open(target.host, 'switch-a');
  assert.deepEqual(target.host.draftAttachments, [attached]);
  assert.ok(live(attached));
});

test('an upload that finishes while no view is open is ready when the session reopens', async () => {
  const before = view('in-flight');
  addDraftFiles(before.host, [png('slow.png')], false);
  await settle();
  before.host.revision += 1;
  unbindDraftAttachments(before.host);
  before.uploads[0]!.finish();
  await settle();

  const [restored] = view('in-flight').host.draftAttachments;
  assert.equal(restored?.status, 'uploaded');
  assert.equal(restored?.ref?.attachmentId, restored?.attachmentId);
});

test('removing an attachment revokes only its preview, in every open view', async () => {
  const first = view('remove');
  const gone = await attach(first, 'gone.png');
  const kept = await attach(first, 'kept.png');
  const second = view('remove');
  removeDraftAttachment(first.host, gone.attachmentId, false);
  assert.deepEqual(first.host.draftAttachments, [kept]);
  assert.deepEqual(second.host.draftAttachments, [kept]);
  assert.equal(live(gone), false);
  assert.ok(live(kept));
});

test('sending empties the stored draft and hands the live preview to the timeline', async () => {
  const target = view('send');
  const attached = await attach(target, 'sent.png');
  target.host.draft = 'look at this';
  await sendNativeMessage(target.host);
  assert.deepEqual(target.host.draftAttachments, []);
  assert.deepEqual(readDraftAttachments(draftAttachmentsKey(target.host, false)), []);
  assert.equal(target.host.sentAttachmentPreviews.get(attached.attachmentId), attached.previewUrl);
  assert.ok(live(attached), 'the timeline still shows the sent preview');
});

test('leaving a session while its send uploads keeps the draft and sends nothing', async () => {
  const target = view('leave');
  const key = draftAttachmentsKey(target.host, false);
  const failed = await attach(target, 'retry.png');
  putDraftAttachments(key, [{ ...failed, status: 'error', ref: undefined }]);
  target.host.draft = 'for the first session';
  const sending = sendNativeMessage(target.host);
  await settle();
  open(target.host, 'elsewhere');
  target.uploads.at(-1)!.finish();
  await sending;
  assert.equal(target.host.localCommand, undefined);
  assert.equal(readDraftAttachments(key)[0]?.status, 'uploaded');
  assert.ok(live(failed));
});

test('closing a session revokes its draft previews; a refused close or an interrupt keeps them', async () => {
  const target = view('close');
  const attached = await attach(target, 'close.png');
  await runSessionAction(target.host, Methods.NATIVE_SESSION_INTERRUPT);
  target.fail.add(Methods.NATIVE_SESSION_CLOSE);
  await runSessionAction(target.host, Methods.NATIVE_SESSION_CLOSE);
  assert.deepEqual(target.host.draftAttachments, [attached]);
  assert.ok(live(attached));
  target.fail.clear();
  await runSessionAction(target.host, Methods.NATIVE_SESSION_CLOSE);
  assert.deepEqual(target.host.draftAttachments, []);
  assert.equal(live(attached), false);
});

test('new-session attachments survive a route change apart from session drafts', () => {
  const before = view('');
  addDraftFiles(before.host, [png('launch.png')], true);
  assert.equal(before.uploads.length, 0, 'nothing uploads before the session exists');
  const [pending] = before.host.newSessionAttachments;
  unbindDraftAttachments(before.host);
  const after = view('other');
  assert.deepEqual(after.host.newSessionAttachments, [pending]);
  assert.deepEqual(after.host.draftAttachments, []);
  const key = draftAttachmentsKey(after.host, true);
  releaseDraftAttachments(key, [pending!]);
  assert.ok(live(pending), 'release hands over the preview');
  putDraftAttachments(key, [pending!]);
  discardDraftAttachments(key);
  assert.equal(live(pending), false);
});
