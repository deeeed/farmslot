import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { test } from 'node:test';

import {
  Methods,
  type NativeSessionAttachmentUploadParams,
  type NativeSessionInfo,
} from '@farmslot/protocol';

import type { NativeSessionViewState } from './native-session-view/native-session-view-state.js';
import { currentUploadRef, type DraftNativeAttachment } from './native-attachments.js';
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
const { deliverLocalCommand } = await import('./native-session-view/native-session-view-outbox.js');
const { sendNativeMessage } =
  await import('./native-session-view/native-session-view-composer-effects.js');
const { draftToken, markFiles } = await import('./inline-token-draft.js');
const { loadPastes, pastedDraftItem } = await import('./native-pasted-text.js');
const { createNativeSession } =
  await import('./native-session-view/native-session-view-session-effects.js');
const { loadLocalSessionState } =
  await import('./native-session-view/native-session-view-inventory-effects.js');
const { confirmCloseKeepHeld } =
  await import('./native-session-view/native-session-manual-slot-close.js');
const { runSessionAction } =
  await import('./native-session-view/native-session-view-action-effects.js');

const png = (name: string) =>
  new File([new Uint8Array([137, 80, 78, 71])], name, { type: 'image/png' });
const live = (item: DraftNativeAttachment | undefined) =>
  Boolean(item?.previewUrl && resolveObjectURL(item.previewUrl));

interface Upload {
  params: NativeSessionAttachmentUploadParams;
  finish(): void;
  reject(error: Error): void;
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
      generation: 'gen-1',
      state: 'idle',
      capabilities: { attachments: ['image'] } as NativeSessionInfo['capabilities'],
    } as NativeSessionInfo,
    draft: '',
    draftAttachments: [],
    pendingCommands: [],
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
        return new Promise<unknown>((resolve, reject) => {
          uploads.push({
            params,
            reject,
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
  } as Partial<NativeSessionViewState> as NativeSessionViewState;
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

/** Starts a Co-Pilot conversation that comes up as `created`, with `prompt` as its first message. */
function createNativeSessionWith(
  { host }: ReturnType<typeof view>,
  created: Pick<NativeSessionInfo, 'id' | 'executionNodeId' | 'generation'>,
  prompt: string,
) {
  Object.assign(host, {
    prompt,
    fixedTarget: true,
    fixture: {},
    storageScope: 'farm',
    executionPicker: { toSelection: () => ({ effort: null }) },
    ensureSession: async () => created,
    select: (id: string) => open(host, id),
    refreshSessions: async () => undefined,
  });
  return createNativeSession(host);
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
  assert.deepEqual(target.host.pendingCommands, []);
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

test('an upload from before a resume, or too old for the host, is sent again', async () => {
  const target = view('resume');
  const attached = await attach(target, 'again.png');
  target.host.session = { ...target.host.session!, generation: 'gen-2' };
  target.host.draft = 'after resume';
  const sending = sendNativeMessage(target.host);
  await settle();
  assert.equal(target.uploads.length, 2, 'the new generation has no copy of the file');
  target.uploads[1]!.finish();
  await sending;
  assert.equal(
    target.host.pendingCommands[0]?.attachments?.[0]?.attachmentId,
    attached.attachmentId,
  );

  assert.ok(currentUploadRef(attached, 'gen-1', attached.staged!.at + 60_000));
  assert.equal(currentUploadRef(attached, 'gen-1', attached.staged!.at + 6 * 3_600_000), undefined);
});

test('a Co-Pilot launch left before it started returns with its text and its image together', () => {
  const launch = view('');
  addDraftFiles(launch.host, [png('copilot.png')], true);
  const [pending] = launch.host.newSessionAttachments;
  stored.set('farm:new-prompt', 'first message');
  unbindDraftAttachments(launch.host);

  const { host } = view('copilot-1');
  host.fixedTarget = true;
  host.legacyCopilotSessionKey = host.sessionKey;
  host.receipts = [];
  loadLocalSessionState(host);
  assert.equal(host.draft, 'first message');
  assert.deepEqual(host.draftAttachments, [pending]);
  assert.deepEqual(host.newSessionAttachments, []);
  discardDraftAttachments(draftAttachmentsKey(host, false));
});

test('a first upload that fails after the reader moved on goes back to its own session', async () => {
  const target = view('');
  const { host } = target;
  addDraftFiles(host, [png('first.png')], true);
  const [pending] = host.newSessionAttachments;
  const created = { id: 'created', executionNodeId: 'local', generation: 'gen-1' };
  const create = createNativeSessionWith(target, created, 'describe this');
  await settle();
  assert.equal(host.selectedId, 'created');
  open(host, 'moved-on');
  host.draft = 'unrelated';
  target.uploads[0]!.reject(new Error('connection lost'));
  await create;
  assert.equal(host.draft, 'unrelated');
  assert.equal(host.error, '');
  assert.match(stored.get('farm:draft:created')!, /^describe this \uFFFC/);
  open(host, 'created');
  assert.equal(host.draftAttachments[0]?.attachmentId, pending!.attachmentId);
  assert.equal(host.draftAttachments[0]?.status, 'error');
  assert.deepEqual(host.newSessionAttachments, []);
  assert.ok(live(pending));
});

test('a first message that settles late leaves a newly typed one alone', async () => {
  for (const outcome of ['finish', 'reject'] as const) {
    const target = view('');
    const { host } = target;
    addDraftFiles(host, [png('first.png')], true);
    const created = { id: `late-${outcome}`, executionNodeId: 'local', generation: 'gen-1' };
    const create = createNativeSessionWith(target, created, 'first');
    stored.set('farm:new-prompt', 'first');
    await settle();
    open(host, '');
    host.prompt = 'second';
    stored.set('farm:new-prompt', 'second');
    if (outcome === 'finish') target.uploads[0]!.finish();
    else target.uploads[0]!.reject(new Error('connection lost'));
    await create;
    assert.equal(host.prompt, 'second', outcome);
    assert.equal(stored.get('farm:new-prompt'), 'second', outcome);
    unbindDraftAttachments(host);
  }
});

test('a first message that fails to send after leaving reports nothing in the open chat', async () => {
  const target = view('');
  const { host } = target;
  host.deliver = (command) => deliverLocalCommand(host, command);
  target.fail.add(Methods.NATIVE_SESSION_SEND);
  addDraftFiles(host, [png('first.png')], true);
  const created = { id: 'send-late', executionNodeId: 'local', generation: 'gen-1' };
  const create = createNativeSessionWith(target, created, 'hello');
  await settle();
  open(host, 'elsewhere');
  host.error = 'its own error';
  target.uploads[0]!.finish();
  await create;
  assert.ok(target.calls.includes(Methods.NATIVE_SESSION_SEND));
  assert.equal(host.error, 'its own error');
  assert.ok(
    stored.get('farmslot-native:farm:outbox:send-late'),
    'the send is still tracked for its own chat',
  );
});

test('a late first-upload failure returns its text to a view opened meanwhile', async () => {
  const target = view('');
  addDraftFiles(target.host, [png('first.png')], true);
  const created = { id: 'remounted', executionNodeId: 'local', generation: 'gen-1' };
  const create = createNativeSessionWith(target, created, 'describe this');
  await settle();
  unbindDraftAttachments(target.host);
  const reopened = view('remounted').host;
  target.uploads[0]!.reject(new Error('connection lost'));
  await create;
  assert.equal(reopened.draftAttachments[0]?.status, 'error');
  assert.equal(markFiles(reopened.draft, reopened.draftAttachments), 'describe this [Image #1]');
});

test('editing the draft while send uploads a pending file preserves edits and does not send stale text', async () => {
  const target = view('edit-during-upload');
  const key = draftAttachmentsKey(target.host, false);
  const failed = await attach(target, 'restored.png');
  putDraftAttachments(key, [{ ...failed, status: 'pending', ref: undefined }]);
  target.host.draft = `initial ${draftToken(failed.attachmentId)}`;
  const sending = sendNativeMessage(target.host);
  await settle();
  target.host.draft = `initial ${draftToken(failed.attachmentId)} plus more`;
  target.uploads.at(-1)!.finish();
  await sending;
  assert.deepEqual(target.host.pendingCommands, []);
  assert.equal(target.host.draft, `initial ${draftToken(failed.attachmentId)} plus more`);
  assert.equal(readDraftAttachments(key)[0]?.status, 'uploaded');
});

test('closing a held session from its dialog drops its draft even after switching away', async () => {
  const target = view('held');
  const attached = await attach(target, 'held.png');
  target.host.manualClosePrompt = {
    slotId: 'slot-1',
    sessionId: 'held',
    executionNodeId: 'local',
    sessionClosed: false,
    busy: false,
    error: '',
    draftKey: draftAttachmentsKey(target.host, false),
  };
  open(target.host, 'another');
  await confirmCloseKeepHeld(target.host);
  open(target.host, 'held');
  assert.deepEqual(target.host.draftAttachments, []);
  assert.equal(live(attached), false);
});

test('pasted texts stay stored until the first message has its uploads', async () => {
  for (const outcome of ['finish', 'reject'] as const) {
    const target = view('');
    const { host } = target;
    addDraftFiles(host, [png('shot.png')], true);
    putDraftAttachments('farm:new-attachments', [pastedDraftItem('a wall of logs')]);
    const created = { id: `pasted-${outcome}`, executionNodeId: 'local', generation: 'gen-1' };
    const create = createNativeSessionWith(target, created, 'typed');
    await settle();
    assert.equal(target.uploads.length, 1);
    assert.equal(loadPastes('farm:new-attachments').length, 1, 'a reload here still has them');
    assert.equal(host.draftAttachments.length, 0);
    if (outcome === 'finish') target.uploads[0]!.finish();
    else target.uploads[0]!.reject(new Error('connection lost'));
    await create;
    assert.equal(loadPastes('farm:new-attachments').length, 0);
    assert.deepEqual(host.newSessionAttachments, []);
    // A failed upload leaves the whole message, pastes included, in the started chat's composer.
    assert.equal(
      markFiles(host.draft, host.draftAttachments),
      outcome === 'finish' ? '' : 'a wall of logs\n\ntyped [Image #1]',
    );
    assert.equal(host.draftAttachments.length, outcome === 'finish' ? 0 : 1);
  }
});

/** Makes the shown session a stopped one, resumed as `resumedId`. */
function resumable({ host }: ReturnType<typeof view>, resumedId: string) {
  Object.assign(host, {
    canSend: false,
    historyCurrent: true,
    create: (session: NativeSessionInfo, draft: Parameters<typeof createNativeSession>[2]) =>
      createNativeSession(host, session, draft),
    session: {
      ...host.session,
      state: 'closed',
      nativeSessionId: 'provider-1',
      capabilities: { ...host.session!.capabilities, resume: true },
    },
    fixedTarget: true,
    fixture: {},
    storageScope: 'farm',
    ensureSession: async () => ({
      id: resumedId,
      executionNodeId: 'local',
      generation: 'gen-2',
    }),
    select: (id: string) => open(host, id),
    refreshSessions: async () => undefined,
  });
}

test('a resume keeps its whole message stored until the pending command holds it', async () => {
  const target = view('stopped');
  const { host } = target;
  addDraftFiles(host, [png('shot.png')], false);
  await settle();
  target.uploads[0]!.finish();
  await settle();
  putDraftAttachments(draftAttachmentsKey(host, false), [pastedDraftItem('a wall of logs')]);
  host.draft = 'typed';
  host.replyTarget = { author: 'user', label: 'You', preview: 'Earlier', quote: 'Earlier' };
  resumable(target, 'resumed');
  const send = sendNativeMessage(host);
  await settle();
  const message = '> Replying to my earlier message:\n> Earlier\n\na wall of logs\n\ntyped ';
  const shot = draftToken(target.uploads[0]!.params.attachmentId);
  assert.equal(target.uploads.length, 2, 'the resumed session needs its own upload');
  assert.equal(stored.get('farm:draft:resumed'), message + shot, 'a reload here still has it');
  target.uploads[1]!.finish();
  await send;
  assert.equal(stored.has('farm:draft:resumed'), false);
  assert.equal(JSON.parse(stored.get('farm:outbox:resumed')!)[0].text, `${message}[Image #1]`);
});

test('a first message storage cannot take waits as a chip in the chat it started', async (t) => {
  const target = view('');
  const { host } = target;
  addDraftFiles(host, [png('shot.png')], true);
  putDraftAttachments('farm:new-attachments', [pastedDraftItem('a wall of logs')]);
  const created = { id: 'full-storage', executionNodeId: 'local', generation: 'gen-1' };
  const create = createNativeSessionWith(target, created, 'typed');
  await settle();
  open(host, 'moved-on');
  t.mock.method(globalThis.localStorage, 'setItem', () => {
    throw new Error('QuotaExceededError');
  });
  target.uploads[0]!.finish();
  await create;
  assert.equal(host.draftAttachments.length, 0);
  open(host, 'full-storage');
  assert.deepEqual(
    host.draftAttachments.map((item) => item.pastedText ?? item.filename),
    ['shot.png', 'a wall of logs\n\ntyped'],
  );
});

test('a first message stays with its own node when the view moves to another', async () => {
  const target = view('');
  const { host } = target;
  Object.assign(host, { sessionKey: (suffix: string) => `${host.selectedNodeId}:${suffix}` });
  addDraftFiles(host, [png('shot.png')], true);
  const created = { id: 'node-a-chat', executionNodeId: 'local', generation: 'gen-1' };
  const create = createNativeSessionWith(target, created, 'typed');
  await settle();
  host.selectedNodeId = 'node-b';
  open(host, 'moved-on');
  target.uploads[0]!.reject(new Error('connection lost'));
  await create;
  assert.match(stored.get('local:draft:node-a-chat')!, /^typed \uFFFC/);
  assert.equal(stored.has('node-b:draft:node-a-chat'), false);
});

test('a resume storage cannot save keeps its pastes where they were', async (t) => {
  const target = view('refused');
  const { host } = target;
  addDraftFiles(host, [png('shot.png')], false);
  await settle();
  target.uploads[0]!.finish();
  await settle();
  const source = draftAttachmentsKey(host, false);
  putDraftAttachments(source, [pastedDraftItem('a wall of logs')]);
  const items = [...host.draftAttachments];
  resumable(target, 'refused-resumed');
  t.mock.method(globalThis.localStorage, 'setItem', () => {
    throw new Error('QuotaExceededError');
  });
  const resume = createNativeSession(host, host.session, {
    text: 'a wall of logs',
    attachments: items,
  });
  await settle();
  assert.equal(target.uploads.length, 2);
  assert.equal(loadPastes(source).length, 1, 'a reload here still has them');
  target.uploads[1]!.finish();
  await resume;
  assert.equal(host.draft, 'a wall of logs', 'back in the composer, with the error shown');
  assert.match(host.error, /storage is unavailable/);
  assert.equal(readDraftAttachments(source).length, 0, 'and held once');
});
