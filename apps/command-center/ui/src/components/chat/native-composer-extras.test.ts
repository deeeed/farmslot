import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { NativeSessionInfo } from '@farmslot/protocol';

import { litBinding, litBindings, litButtonClick, litText } from '../../testing/lit-text.js';

import type { NativeSessionViewState } from './native-session-view/native-session-view-state.js';
import type { LocalCommand } from './native-session-view/native-session-view-types.js';

// Node lacks the page address, localStorage and the elements the composer modules read.
const stored = new Map<string, string>();
class FakeTextarea extends EventTarget {
  selectionStart = 0;
  selectionEnd = 0;
  value = '';
  focused = false;
  setRangeText(text: string, start: number, end: number) {
    this.value = this.value.slice(0, start) + text + this.value.slice(end);
    this.selectionStart = this.selectionEnd = start + text.length;
  }
  focus() {
    this.focused = true;
  }
}
Object.assign(globalThis, {
  window: new EventTarget(),
  location: { protocol: 'http:', hostname: 'localhost', hash: '#native' },
  HTMLTextAreaElement: FakeTextarea,
  localStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  },
});
// lit picks its server build only when it loads before `document` exists.
await import('lit');
Object.assign(globalThis, { document: new EventTarget() });

const { renderComposerAttachmentStrip } = await import('./native-attachments.js');
const {
  bindDraftAttachments,
  discardDraftAttachments,
  readDraftAttachments,
  restoreDraftAttachments,
} = await import('./native-draft-attachments-store.js');
const { COMPOSER_PASTE_OPEN, loadPastes } = await import('./native-pasted-text.js');
const { handleComposerPaste } =
  await import('./native-session-view/native-session-view-card-attachment-effects.js');
const { canReply, renderPastePreview, renderReplyBanner, startReply } =
  await import('./native-session-view/native-session-view-composer-extras.js');
const { sendNativeMessage, takeUnsentDraft } =
  await import('./native-session-view/native-session-view-composer-effects.js');
const { createNativeSession } =
  await import('./native-session-view/native-session-view-session-effects.js');
const { isCreateButtonDisabled } =
  await import('./native-session-view/native-session-view-model.js');
const { renderSessionPeek } =
  await import('./native-session-view/native-session-peek-renderers.js');

const WALL = Array.from({ length: 6 }, (_, index) => `log ${index + 1}`).join('\n');

function view(sessionId: string, overrides: Partial<NativeSessionViewState> = {}) {
  const delivered: { command: LocalCommand; delivery?: 'steer' }[] = [];
  const textarea = new FakeTextarea();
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
    sessions: [],
    draft: '',
    prompt: '',
    draftAttachments: [],
    newSessionAttachments: [],
    pastePreviewId: '',
    isConnected: true,
    connected: true,
    inputAllowed: true,
    canSend: true,
    busy: false,
    error: '',
    revision: 1,
    key: (suffix: string) => `extras:${suffix}`,
    sessionKey: (suffix: string) => `extras:${suffix}`,
    schedule: () => undefined,
    updateComplete: Promise.resolve(true),
    renderRoot: { querySelector: () => textarea } as unknown,
    deliver: async (command: LocalCommand, delivery?: 'steer') => {
      delivered.push({ command, delivery });
      return undefined;
    },
    ...overrides,
  } as Partial<NativeSessionViewState> as NativeSessionViewState;
  bindDraftAttachments(host);
  textarea.addEventListener('input', () => {
    if (host.selectedId) host.draft = textarea.value;
    else host.prompt = textarea.value;
  });
  return { host, delivered, textarea };
}

/** Pastes as the browser does; returns whether the browser was left to insert the text itself. */
function paste(
  { host, textarea }: ReturnType<typeof view>,
  text: string,
  options: { forNewSession?: boolean; files?: File[] } = {},
): boolean {
  let native = true;
  const event = {
    clipboardData: { items: [], files: options.files ?? [], getData: () => text },
    currentTarget: textarea,
    preventDefault: () => {
      native = false;
    },
  };
  Reflect.apply(handleComposerPaste, undefined, [host, event, options.forNewSession ?? false]);
  return native;
}

test('a large paste becomes a chip in its own session; a short one stays with the browser', () => {
  const target = view('collapse');
  assert.equal(paste(target, 'two\nlines'), true);
  assert.equal(target.host.draftAttachments.length, 0);
  assert.equal(paste(target, WALL.replaceAll('\n', '\r\n')), false);
  assert.equal(target.host.draftAttachments[0]?.pastedText, WALL);
  assert.match(
    litText(renderComposerAttachmentStrip(target.host.draftAttachments, () => undefined)),
    /native-paste-chip[\s\S]*Pasted text · 6 lines/,
  );

  target.host.selectedId = 'collapse-other';
  restoreDraftAttachments(target.host);
  assert.deepEqual(target.host.draftAttachments, [], 'another session has none of it');
  target.host.selectedId = 'collapse';
  restoreDraftAttachments(target.host);
  assert.equal(target.host.draftAttachments.length, 1);
  assert.equal(loadPastes('extras:draft-attachments:collapse')[0]?.pastedText, WALL, 'reload');
});

test('a pasted file is still attached, not read as text', () => {
  const target = view('files');
  const file = new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' });
  assert.equal(paste(target, WALL, { files: [file], forNewSession: true }), false);
  assert.deepEqual(
    target.host.newSessionAttachments.map((item) => [item.filename, item.pastedText]),
    [['shot.png', undefined]],
  );
  discardDraftAttachments('extras:new-attachments');
});

test('a large paste over selected text replaces it', () => {
  const target = view('selection');
  target.textarea.value = 'keep this';
  target.textarea.selectionStart = 5;
  target.textarea.selectionEnd = 9;
  paste(target, WALL);
  assert.equal(target.host.draft, 'keep ');
});

for (const delivery of [undefined, 'steer'] as const) {
  test(`${delivery ?? 'send'} carries the reply and pastes, then clears them`, async () => {
    const target = view(`send-${delivery}`);
    const { host, delivered } = target;
    paste(target, WALL);
    paste(target, 'y'.repeat(400));
    startReply(host, 'assistant', 'Which log?');
    assert.match(litText(renderReplyBanner(host)), /Replying to claude[\s\S]*Which log\?/);
    host.draft = 'this one';
    await sendNativeMessage(host, delivery);
    assert.equal(delivered[0]?.delivery, delivery);
    assert.equal(
      delivered[0]?.command.text,
      `> Replying to your earlier message:\n> Which log?\n\n${WALL}\n\n${'y'.repeat(400)}\n\nthis one`,
    );
    assert.equal(delivered[0]?.command.attachments, undefined, 'pasted text is never uploaded');
    assert.deepEqual(host.draftAttachments, []);
    assert.equal(host.replyTarget, undefined);
    assert.equal(host.draft, '');
    assert.deepEqual(loadPastes(`extras:draft-attachments:send-${delivery}`), []);
  });
}

test('a paste alone can be sent, a reply alone cannot', async () => {
  const target = view('alone');
  startReply(target.host, 'user', 'Earlier');
  await sendNativeMessage(target.host);
  assert.equal(target.delivered.length, 0);
  assert.ok(target.host.replyTarget);
  target.host.replyTarget = undefined;
  paste(target, WALL);
  await sendNativeMessage(target.host);
  assert.equal(target.delivered[0]?.command.text, WALL);
});

test('New Chat enables Start for a paste alone and sends it as the first message', async () => {
  const { host, delivered, textarea } = view('');
  Object.assign(host, {
    fixedTarget: true,
    fixture: {},
    storageScope: 'extras',
    executionPicker: { toSelection: () => ({ effort: null }) },
    ensureSession: async () => ({
      id: 'created',
      executionNodeId: 'local',
      generation: 'gen-1',
    }),
    select: (id: string) => {
      host.selectedId = id;
      restoreDraftAttachments(host);
    },
    refreshSessions: async () => undefined,
  });
  assert.equal(isCreateButtonDisabled(host), true);
  paste({ host, delivered, textarea }, WALL, { forNewSession: true });
  assert.equal(isCreateButtonDisabled(host), false);
  await createNativeSession(host);
  assert.equal(delivered[0]?.command.text, WALL);
  assert.deepEqual(host.newSessionAttachments, []);
  assert.deepEqual(readDraftAttachments('extras:new-attachments'), []);
});

test('a closed session resumes with its pastes and reply in the text, once', async () => {
  const resumed: unknown[] = [];
  const target = view('resume', {
    canSend: false,
    historyCurrent: true,
    receipts: [],
    create: async (_session, draft) => void resumed.push(draft?.text, draft?.attachments?.length),
  });
  target.host.session = {
    ...target.host.session!,
    state: 'closed',
    nativeSessionId: 'provider-1',
    capabilities: { ...target.host.session!.capabilities, resume: true },
  };
  paste(target, WALL);
  target.host.draft = 'continue';
  await sendNativeMessage(target.host);
  assert.deepEqual(resumed, [`${WALL}\n\ncontinue`, 1]);
});

test('the preview shows the text, and Paste inline moves it to the caret', async () => {
  const target = view('preview');
  const { host, textarea } = target;
  paste(target, WALL);
  const opened: string[] = [];
  const chip = new EventTarget();
  chip.addEventListener(COMPOSER_PASTE_OPEN, (event) => {
    opened.push(String((event as CustomEvent).detail));
  });
  const open = litBindings(
    renderComposerAttachmentStrip(host.draftAttachments, () => undefined),
    '@click=',
  )[0];
  assert(typeof open === 'function');
  Reflect.apply(open, undefined, [{ currentTarget: chip }]);
  assert.deepEqual(opened, [host.draftAttachments[0]?.attachmentId]);

  host.pastePreviewId = opened[0]!;
  assert.match(litText(renderPastePreview(host)), /log 1\nlog 2/);
  textarea.value = 'before after';
  textarea.selectionStart = textarea.selectionEnd = 7;
  litButtonClick(renderPastePreview(host), 'native-paste-inline')?.();
  await host.updateComplete;
  assert.equal(host.draft, `before ${WALL}after`);
  assert.equal(host.draftAttachments.length, 0);
  assert.equal(host.pastePreviewId, '');
  assert.equal(textarea.focused, true);

  paste(target, WALL);
  host.pastePreviewId = host.draftAttachments[0]!.attachmentId;
  litButtonClick(renderPastePreview(host), 'native-paste-preview-remove')?.();
  assert.deepEqual(host.draftAttachments, []);
});

test('text moved to another launch target takes its pastes along', () => {
  const target = view('move');
  paste(target, WALL);
  target.host.draft = 'typed';
  assert.equal(takeUnsentDraft(target.host), `${WALL}\n\ntyped`);
  assert.deepEqual(target.host.draftAttachments, []);
});

test('replies need input here, and never answer a subagent through its parent', () => {
  assert.equal(canReply(view('reply').host), true);
  assert.equal(canReply(view('reply', { inputAllowed: false }).host), false);
  const { host } = view('reply');
  Object.assign(host, { subagentView: { id: 'child' } });
  assert.equal(canReply(host), false);
});

test('the peek header pins the peeked session under its name', () => {
  const { host } = view('main');
  const peekSession = { sessionId: 'peeked-session', executionNodeId: 'macwork', hash: '#native' };
  Object.assign(host, {
    peekSession,
    hasFarmWorkspaceAccess: true,
    storageScope: 'farm-scope',
    sessions: [{ id: 'peeked-session', executionNodeId: 'macwork', name: 'Fix login' }],
  });
  const peek = renderSessionPeek(host);
  assert.match(litText(peek), /Open full<\/a[\s\S]*<workspace-pin\s+compact/);
  assert.equal(litBinding(peek, '.nativeSessionId='), 'peeked-session');
  assert.equal(litBinding(peek, '.executionNodeId='), 'macwork');
  assert.equal(litBinding(peek, '.label='), 'Fix login');
  // Stored pins carry their scope: without it here, a pin could be neither shown nor removed.
  assert.equal(litBinding(peek, '.workspaceScope='), 'farm-scope');
  Object.assign(host, { hasFarmWorkspaceAccess: false });
  assert.doesNotMatch(litText(renderSessionPeek(host)), /workspace-pin/);
});
