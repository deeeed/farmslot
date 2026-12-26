import assert from 'node:assert/strict';
import { test } from 'node:test';

import { litBinding, litButtonClick, litText } from '../../testing/lit-text.js';

import type { NativeSessionViewState } from './native-session-view/native-session-view-state.js';
import type { LocalCommand } from './native-session-view/native-session-view-types.js';

// Node lacks the page address, localStorage and the elements the composer modules read.
const stored = new Map<string, string>();
class FakeField extends EventTarget {
  selectionStart = 0;
  selectionEnd = 0;
  value = '';
  items: unknown[] = [];
  focused = false;
  write(text: string, start: number, end: number) {
    this.value = this.value.slice(0, start) + text + this.value.slice(end);
    this.selectionStart = this.selectionEnd = start + text.length;
    this.dispatchEvent(new Event('input'));
  }
  insertItems(ids: string[]) {
    this.write(ids.map(draftToken).join(' '), this.selectionStart, this.selectionEnd);
  }
  replaceItem(id: string, text: string) {
    const start = this.value.indexOf(draftToken(id));
    this.write(text, start, start + draftToken(id).length);
    discardDraftAttachments('extras:draft-attachments:preview', id);
  }
  dropItems(ids: string[]) {
    for (const id of ids) this.value = this.value.replaceAll(draftToken(id), '');
  }
  insertText(text: string) {
    this.write(text, this.selectionStart, this.selectionEnd);
  }
  pasteDraft() {
    return false;
  }
  focus() {
    this.focused = true;
  }
}
Object.assign(globalThis, {
  window: new EventTarget(),
  location: { protocol: 'http:', hostname: 'localhost', hash: '#native' },
  localStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  },
});
// lit picks its server build only when it loads before `document` exists.
await import('lit');
Object.assign(globalThis, { document: new EventTarget() });

const { composeDraftMessage, draftToken, draftTokenLabels, dropDraftTokens, placeDraftTokens } =
  await import('./inline-token-draft.js');
const {
  bindDraftAttachments,
  discardDraftAttachments,
  readDraftAttachments,
  restoreDraftAttachments,
} = await import('./native-draft-attachments-store.js');
const { commentDraftItem, loadPastes, pastedDraftItem } = await import('./native-pasted-text.js');
const { handleComposerPaste } =
  await import('./native-session-view/native-session-view-card-attachment-effects.js');
const { addComposerItems, editComposerComment, handleTokensChanged } =
  await import('./native-session-view/native-session-view-composer-field.js');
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
  const textarea = new FakeField();
  const host: NativeSessionViewState = Object.create(null);
  Object.assign(host, {
    selectedId: sessionId,
    selectedNodeId: 'local',
    session: {
      id: sessionId,
      executionNodeId: 'local',
      runner: 'claude',
      generation: 'gen-1',
      state: 'idle',
      capabilities: { attachments: ['image'] },
    },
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
    renderRoot: { querySelector: () => textarea },
    deliver: async (command: LocalCommand, delivery?: 'steer') => {
      delivered.push({ command, delivery });
      return undefined;
    },
    ...overrides,
  });
  bindDraftAttachments(host);
  textarea.addEventListener('input', () => {
    if (host.selectedId) host.draft = textarea.value;
    else host.prompt = textarea.value;
  });
  return { host, delivered, textarea };
}

/** Pastes as the browser does. */
function paste(
  { host, textarea }: ReturnType<typeof view>,
  text: string,
  options: { forNewSession?: boolean; files?: File[] } = {},
): void {
  const event = {
    clipboardData: { items: [], files: options.files ?? [], getData: () => text },
    currentTarget: textarea,
    preventDefault: () => undefined,
  };
  Reflect.apply(handleComposerPaste, undefined, [host, event, options.forNewSession ?? false]);
}

test('a large paste becomes a chip in its own session; a short one is typed text', () => {
  const target = view('collapse');
  paste(target, 'two\nlines');
  assert.equal(target.host.draft, 'two\nlines');
  assert.equal(target.host.draftAttachments.length, 0);
  paste(target, WALL.replaceAll('\n', '\r\n'));
  assert.equal(target.host.draftAttachments[0]?.pastedText, WALL);
  const id = target.host.draftAttachments[0]!.attachmentId;
  assert.equal(target.host.draft, `two\nlines${draftToken(id)}`);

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
  paste(target, WALL, { files: [file], forNewSession: true });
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
  assert.equal(
    target.host.draft,
    `keep ${draftToken(target.host.draftAttachments[0]!.attachmentId)}`,
  );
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
  const indented = Array.from({ length: 6 }, (_, index) => `  log ${index + 1}`).join('\n');
  paste(target, indented);
  await sendNativeMessage(target.host);
  assert.equal(target.delivered[0]?.command.text, indented);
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

test('the preview shows the text, and Paste inline writes it where the chip was', async () => {
  const target = view('preview');
  const { host, textarea } = target;
  textarea.value = 'before after';
  textarea.selectionStart = textarea.selectionEnd = 7;
  paste(target, WALL);
  host.pastePreviewId = host.draftAttachments[0]!.attachmentId;
  assert.match(litText(renderPastePreview(host)), /log 1\nlog 2/);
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
  assert.equal(host.draft, `before ${WALL}after`);
});

test('each item is sent where it stands, files numbered in upload order', async () => {
  const target = view('places');
  const { host, delivered, textarea } = target;
  Object.assign(host, {
    api: {
      request: async (_method: string, params: { attachmentId: string; filename: string }) => ({
        ...params,
        kind: 'image',
        complete: true,
        receivedBytes: 1,
      }),
    },
  });
  const png = (name: string) => new File([new Uint8Array([137, 80])], name, { type: 'image/png' });
  textarea.write('compare  with  using  ok', 0, 0);
  const at = (offset: number) => (textarea.selectionStart = textarea.selectionEnd = offset);
  // Added back to front: the order of the message counts, not the order of the pastes.
  at(21);
  paste(target, WALL);
  at(14);
  paste(target, '', { files: [png('second.png')] });
  at(8);
  paste(target, '', { files: [png('first.png')] });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await sendNativeMessage(host);
  const command = delivered[0]!.command;
  assert.equal(command.text, `compare [Image #1] with [Image #2] using ${WALL} ok`);
  assert.deepEqual(
    command.attachments?.map((ref) => ref.filename),
    ['first.png', 'second.png'],
  );
});

test('a draft saved before chips had places keeps the order it was sent in', () => {
  const item = (attachmentId: string, pastedText?: string) => {
    const file = new File(['x'], 'shot.png', { type: 'image/png' });
    return {
      attachmentId,
      file,
      filename: 'shot.png',
      mimeType: 'image/png' as const,
      kind: 'image' as const,
      byteLength: 1,
      status: 'pending' as const,
      progress: 0,
      pastedText,
    };
  };
  const [a, b, f] = ['a', 'b', 'f'].map(draftToken);
  const items = [item('a', WALL), item('b', WALL), item('f')];
  const placed = placeDraftTokens('typed', items);
  assert.equal(placed, `${a}\n\n${b}\n\ntyped ${f}`);
  assert.equal(placeDraftTokens(placed, items), placed, 'placed once');
  assert.equal(placeDraftTokens('/review now', items), `/review now ${f}\n\n${a}\n\n${b}`);
  assert.equal(placeDraftTokens(placed, [items[1]!]), `\n\n${b}\n\ntyped `, 'gone items leave');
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

test('restoring a cut or undone file past the 8-file cap drops the excess token and reports an error', () => {
  const target = view('cap');
  const makeImg = (n: number) => ({
    attachmentId: `img-${n}`,
    file: new File([new Uint8Array([137, 80])], `img-${n}.png`, { type: 'image/png' }),
    filename: `img-${n}.png`,
    mimeType: 'image/png' as const,
    kind: 'image' as const,
    byteLength: 2,
    status: 'pending' as const,
    progress: 0,
  });
  for (let i = 1; i <= 8; i += 1) {
    paste(target, '', { files: [makeImg(i).file], forNewSession: true });
  }
  assert.equal(target.host.newSessionAttachments.length, 8);
  const extra = makeImg(9);
  target.textarea.value += draftToken(extra.attachmentId);
  handleTokensChanged(target.host, { removed: [], restored: [extra] }, true);
  assert.equal(target.host.newSessionAttachments.length, 8);
  assert.equal(target.textarea.value.includes(draftToken(extra.attachmentId)), false);
  assert.match(target.host.error, /At most 8 attachments/);
  discardDraftAttachments('extras:new-attachments');
});

const FIRST = {
  filename: 'src/deep/first.ts',
  lineNumber: 12,
  endLineNumber: 13,
  code: '-old();\n+one();\n+two();',
  note: 'Keep the old call.',
};
const SECOND = { filename: 'second.ts', lineNumber: 3, code: ' const x = 1;', note: 'Why?' };
const FIRST_TEXT =
  '**`src/deep/first.ts:12-13`**\n```diff\n-old();\n+one();\n+two();\n```\nKeep the old call.';
const SECOND_TEXT = '**`second.ts:3`**\n```diff\n const x = 1;\n```\nWhy?';

test('comments on several files each become a paragraph where their chip stands', () => {
  const items = [commentDraftItem(FIRST, 'a'), commentDraftItem(SECOND, 'b')];
  const [a, b] = ['a', 'b'].map(draftToken);
  const message = (draft: string, held = items) => composeDraftMessage({ draft, items: held });
  assert.equal(message(`${a}${b}`), `${FIRST_TEXT}\n\n${SECOND_TEXT}`);
  assert.equal(
    message(`Fix ${a} \n and ${b}, then test`),
    `Fix\n\n${FIRST_TEXT}\n\n and\n\n${SECOND_TEXT}\n\n, then test`,
  );
  assert.equal(message(`/review ${a}`, [items[0]!]), `/review\n\n${FIRST_TEXT}`);
  const log = [...items, pastedDraftItem(WALL, 'p')];
  assert.equal(
    message(`${b} ${draftToken('p')} ${a}`, log),
    `${SECOND_TEXT}\n\n${WALL}\n\n${FIRST_TEXT}`,
  );
  assert.deepEqual(
    [...draftTokenLabels(`${b}${draftToken('p')}${a}`, log).values()],
    ['[Comment #1 · second.ts:3]', '[Pasted #1 · 6 lines]', '[Comment #2 · first.ts:12-13]'],
  );
  const indented = pastedDraftItem('    if a:\n        b()', 'i');
  assert.equal(
    message(`${a} ${draftToken('i')}`, [items[0]!, indented]),
    `${FIRST_TEXT}\n\n    if a:\n        b()`,
    'a paste keeps its own indentation',
  );
  assert.equal(
    message(`${a}    if a:\n        b()`, [items[0]!]),
    `${FIRST_TEXT}\n\n    if a:\n        b()`,
    'so does one short enough to be typed text',
  );
  const left = dropDraftTokens(`Fix ${a}${b}`, ['a'], 0, 0).value;
  assert.equal(message(left, [items[1]!]), `Fix\n\n${SECOND_TEXT}`);
});

test('a comment chip outlives a reload, takes an edited note, and is sent once as text', async () => {
  const { host, delivered } = view('comment');
  addComposerItems(host, [commentDraftItem(FIRST, 'a'), commentDraftItem(SECOND, 'b')], false);
  assert.deepEqual(
    loadPastes('extras:draft-attachments:comment').map((item) => item.comment),
    [FIRST, SECOND],
  );
  editComposerComment(host, 'b', '  Explain this.  ', false);
  editComposerComment(host, 'a', '   ', false);
  assert.deepEqual(
    host.draftAttachments.map((item) => [item.attachmentId, item.comment?.note]),
    [
      ['a', FIRST.note],
      ['b', 'Explain this.'],
    ],
  );
  assert.equal(loadPastes('extras:draft-attachments:comment')[1]?.comment?.note, 'Explain this.');
  await sendNativeMessage(host);
  assert.equal(delivered.length, 1);
  assert.equal(
    delivered[0]!.command.text,
    `${FIRST_TEXT}\n\n${SECOND_TEXT.replace('Why?', 'Explain this.')}`,
  );
  assert.equal(delivered[0]!.command.attachments, undefined);
  assert.deepEqual(host.draftAttachments, []);
});

test('a comment edited while a file uploads is kept, not sent as it was', async () => {
  const target = view('edited');
  const { host, delivered } = target;
  addComposerItems(host, [commentDraftItem(FIRST, 'a')], false);
  const png = new File([new Uint8Array([137, 80])], 'shot.png', { type: 'image/png' });
  paste(target, '', { files: [png] });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const upload = async (_method: string, params: { attachmentId: string; filename: string }) => {
    editComposerComment(host, 'a', 'Changed my mind.', false);
    return { ...params, kind: 'image', complete: true, receivedBytes: 1 };
  };
  Object.assign(host, { api: { request: upload } });
  await sendNativeMessage(host);
  assert.equal(delivered.length, 0);
  assert.equal(host.draftAttachments[0]?.comment?.note, 'Changed my mind.');
  assert.match(host.error, /comment/);
  // Its editor is still open: what it holds is not saved yet.
  host.pastePreviewId = 'a';
  Object.assign(host.draftAttachments[1]!, { status: 'pending', ref: undefined });
  Object.assign(host, {
    api: {
      request: async (_: string, params: object) => ({
        ...params,
        kind: 'image',
        complete: true,
        receivedBytes: 1,
      }),
    },
  });
  await sendNativeMessage(host);
  assert.equal(delivered.length, 0);
  assert.equal(host.pastePreviewId, 'a');
  host.pastePreviewId = '';
  await sendNativeMessage(host);
  assert.match(delivered[0]!.command.text, /Changed my mind\./);
});
