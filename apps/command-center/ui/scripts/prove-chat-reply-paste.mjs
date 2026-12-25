// Replying to a message, large pastes held as chips in the message box and the peek header's pin, on the built bundle:
// a private gateway, local chats on the fixture runner (which answers with the prompt it got, so
// its reply shows what was sent), real clicks and keys. Pastes are ClipboardEvents dispatched on
// the text field: a real one would take over the operator's clipboard.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/ui/scripts/prove-chat-reply-paste.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  fixture,
  inPage,
  log,
  open,
  reload,
  resize,
  runProof,
  source,
  temporary,
  until,
} from '../../scripts/lib/sessions-proof-stack.mjs';

// The fixture runner answers with the prompt it got instead of its filler text.
const [runnerId] = readdirSync(fixture.cwd);
const runner = path.join(fixture.cwd, runnerId);
const filler = /for\(let i=0;i<300;i\+\+\) (send\(.*delta:)'x'(\}\}\);)/;
const script = readFileSync(runner, 'utf8');
assert.match(script, filler, 'fixture runner reply');
writeFileSync(runner, script.replace(filler, '$1text$2'));
// It records each turn in its working folder; New Chat starts in this checkout, so move it away.
const elsewhere = path.join(temporary, 'checkout-chats');
mkdirSync(elsewhere);
renameSync(runner, `${runner}-fixture`);
writeFileSync(
  runner,
  `#!/bin/sh\ncase "$PWD/" in "${source}"*) cd "${elsewhere}";; esac\nexec "${runner}-fixture" "$@"\n`,
  { mode: 0o700 },
);
// `fixture.cwd` leads the PATH: starting a chat here can only reach the fixture.
for (const name of ['claude', 'claude-agent-acp', 'cursor-agent', 'agent', 'agy', 'gemini', 'grok'])
  writeFileSync(path.join(fixture.cwd, name), '#!/bin/sh\nexit 64\n', { mode: 0o700 });

const STATE = `const main=all.find(e=>e.tagName==='NATIVE-SESSION-VIEW'&&!e.hasAttribute('compact')&&shown(e));
  const peek=id('session-peek-view');const pin=id('session-peek-pin');
  const field=id('native-message')??id('native-prompt');
  return {main:main?.selectedId??'',peek:peek?.initialSessionId??'',draft:field?.value??'',
    form:Boolean(id('native-prompt')),startable:Boolean(id('native-create'))&&!id('native-create').disabled,
    focused:Boolean(field)&&field.getRootNode().activeElement===field,
    banner:text(id('native-reply-banner')),chips:ids('native-paste-open').map(text),
    typed:[...field?.childNodes??[]].filter(n=>n.nodeType===3).map(n=>n.data).join('').trim(),
    preview:id('native-paste-preview-text')?.textContent??'',
    replies:ids('chat-reply-message').length,
    pinned:pin?.shadowRoot?.querySelector('button')?.getAttribute('aria-pressed')??'',
    pinSession:pin?.nativeSessionId??''};`;

const LOGS = Array.from({ length: 8 }, (_, index) => `log line ${index + 1}`).join('\n');
const SEND = "named('BUTTON','Send')";
const NOTES = 'n'.repeat(1229);
const route = (session) =>
  `#native?sessionId=${session.id}&executionNodeId=${session.executionNodeId}`;

const read = (ctx, session) =>
  ctx.call('native.session.read', {
    sessionId: session.id,
    executionNodeId: session.executionNodeId,
    limit: 100,
  });
const prompts = async (ctx, session) =>
  (await read(ctx, session)).events
    .filter((e) => e.type === 'command.submitted')
    .map((e) => e.text);

/** A chat whose runner has answered `text` with the same text. */
async function chat(ctx, name, text) {
  const { session } = await until(() => ctx.create({ name }), name, 90_000);
  const target = { sessionId: session.id, executionNodeId: session.executionNodeId };
  const idle = async () => (await read(ctx, session)).session.state === 'idle';
  await until(idle, `${name} idle`, 90_000);
  await ctx.call('native.session.send', { ...target, commandId: crypto.randomUUID(), text });
  await until(async () => {
    const { session: now, events } = await read(ctx, session);
    return now.state === 'idle' && events.filter((e) => e.text).length >= 2;
  }, `${name} reply`);
  return session;
}

/** Whether the page took the paste over from the browser. */
const paste = (page, field, text) =>
  page.evaluate(
    inPage(`const data=new DataTransfer();data.setData('text/plain',${JSON.stringify(text)});
      return !id('${field}').dispatchEvent(new ClipboardEvent('paste',
        {clipboardData:data,bubbles:true,composed:true,cancelable:true}));`),
  );

async function press(page, key, code) {
  const event = { key, code: key, windowsVirtualKeyCode: code };
  await page.session.call('Input.dispatchKeyEvent', { type: 'keyDown', ...event });
  await page.session.call('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
}

async function composer(ctx, main, other) {
  const { page, drive } = ctx;
  const { click, reach, shot } = drive;
  await open({ page }, route(main));
  await reach((s) => s.main === main.id && s.replies > 0, 'chat with a reply button');

  const beside = await drive.read(`const reply=id('chat-reply-message');
    const row=[...reply.parentElement.querySelectorAll('button')].map(text);
    return row.slice(row.indexOf('Reply')-1,row.indexOf('Reply')+2);`);
  assert.ok(beside.includes('Copy') && beside.includes('Reply'), `beside Copy: ${beside}`);
  await click("id('chat-reply-message')");
  await reach((s) => /Replying to .*Which log\?/.test(s.banner) && s.focused, 'reply banner');
  await press(page, 'Escape', 27);
  await reach((s) => !s.banner, 'Escape cancels the reply');
  await click("id('native-message-reply')");
  await reach((s) => /Replying to/.test(s.banner), 'own messages can be replied to');
  await click("id('native-reply-cancel')");
  await reach((s) => !s.banner, '× cancels the reply');

  assert.equal(await paste(page, 'native-message', LOGS), true);
  assert.equal(await paste(page, 'native-message', NOTES), true);
  await reach(
    (s) => s.chips.join() === '[Pasted #1 · 8 lines],[Pasted #2 · 1.2 KB]' && !s.typed,
    'two chips, nothing in the field',
  );
  await reload({ page });
  await reach((s) => s.chips.length === 2, 'chips survive a reload');
  await click("id('chat-reply-message')");
  await reach((s) => s.banner, 'reply again');
  await shot('desktop-1-reply-and-chips');

  await open({ page }, route(other));
  await reach((s) => s.main === other.id && !s.banner && !s.chips.length, 'another chat is clean');
  await open({ page }, route(main));
  await reach((s) => s.main === main.id && s.chips.length === 2, 'its own chips are back');

  await click("ids('native-paste-open')[1]");
  await reach((s) => s.preview === NOTES, 'preview of the second paste');
  await click("id('native-paste-preview-remove')");
  await reach((s) => !s.preview && s.chips.length === 1, 'Remove drops it');
  await click("id('native-paste-open')");
  await reach((s) => s.preview === LOGS, 'preview of the first');
  await shot('desktop-2-preview');
  await click("id('native-paste-inline')");
  await reach((s) => s.draft === LOGS && !s.chips.length && s.focused, 'Paste inline');
  await page.evaluate(inPage(`const e=id('native-message');e.focus();e.select();`));
  assert.equal(await paste(page, 'native-message', LOGS), true);
  await reach((s) => s.chips.length === 1 && !s.typed, 'a large paste replaces the selection');

  await click("id('chat-reply-message')");
  await reach((s) => s.banner, 'reply for the send');
  // Replying put the caret after the chip.
  await page.session.call('Input.insertText', { text: '\n\nthis one' });
  await click(SEND);
  await reach((s) => !s.banner && !s.chips.length && !s.draft, 'sending clears all three');
  const expected = `> Replying to your earlier message:\n> Which log?\n\n${LOGS}\n\nthis one`;
  await until(async () => (await prompts(ctx, main)).includes(expected), 'the composed message');
  await reach((s) => s.replies === 2, 'its answer');

  assert.equal(await paste(page, 'native-message', LOGS), true);
  await reach((s) => s.chips.length === 1, 'a chip alone');
  await click(SEND);
  await until(async () => (await prompts(ctx, main)).at(-1) === LOGS, 'a chip sent alone');
  await reach((s) => !s.chips.length && s.replies === 3, 'its answer too');
  await shot('desktop-3-sent');
  return expected;
}

async function peekPin({ page, drive }, main, target) {
  const { click, reach, shot } = drive;
  await click(
    "all.find(e=>e.tagName==='A'&&text(e)==='peek-me'&&e.closest('chat-message')&&shown(e))",
  );
  await reach((s) => s.peek === target.id && s.pinned === 'false', 'peek with an unset pin');
  const boxes = await drive.read(`const box=e=>e.getBoundingClientRect();
    const full=box(id('session-peek-open-full')),pin=box(id('session-peek-pin'));
    return {gap:pin.left-full.right,level:Math.abs((pin.top+pin.bottom)-(full.top+full.bottom))/2};`);
  assert.ok(
    boxes.gap >= 0 && boxes.gap < 24 && boxes.level < 4,
    `beside: ${JSON.stringify(boxes)}`,
  );
  const button = "id('session-peek-pin').shadowRoot.querySelector('button')";
  // Unpinned, the browser's copy may still name the session in other keys: read only the pins.
  const pins = () =>
    page.evaluate(`Object.entries(localStorage).filter(([key])=>key.startsWith('farmslot:pinned-slots'))
      .flatMap(([,raw])=>{const v=JSON.parse(raw);return Array.isArray(v)?v:v.pins;})
      .filter(pin=>pin.nativeSessionId===${JSON.stringify(target.id)}).map(pin=>pin.label)`);
  await click(button);
  const pinned = await reach((s) => s.pinned === 'true', 'pinned');
  assert.equal(pinned.pinSession, target.id);
  assert.equal(pinned.main, main.id, 'the main chat stays');
  assert.deepEqual(await pins(), ['reply-other'], 'stored once, under its name');
  await shot('desktop-4-peek-pinned');
  await click(button);
  await reach((s) => s.pinned === 'false', 'unpinned');
  assert.deepEqual(await pins(), []);
  return boxes;
}

async function newChat(ctx) {
  const { page, drive, client } = ctx;
  const { click, reach, shot } = drive;
  await open({ page }, '#native');
  await reach((s) => s.form, 'New Chat form', 30_000);
  await click("id('review-dispatch-runner-codex')");
  await reach((s) => s.form && !s.startable, 'nothing to start with yet');
  assert.equal(await paste(page, 'native-prompt', LOGS), true);
  await reach((s) => s.chips.join() === '[Pasted #1 · 8 lines]' && !s.typed, 'New Chat chip');
  await reach((s) => s.startable, 'a chip alone can start a chat', 60_000);
  await shot('desktop-5-new-chat');
  const before = (await client.call('native.session.list', {})).sessions.map((s) => s.id);
  await click("id('native-create')");
  const { main } = await reach((s) => s.main && !before.includes(s.main), 'the new chat', 60_000);
  const { sessions } = await client.call('native.session.list', {});
  const started = sessions.find((session) => session.id === main);
  await until(async () => (await prompts(ctx, started))[0] === LOGS, 'its first message');
  await reach((s) => !s.chips.length, 'the chip is spent');
}

async function phone({ page, drive }, main) {
  const { click, reach, shot } = drive;
  await resize(page, 375, 812, true);
  await open({ page }, route(main));
  await reach((s) => s.main === main.id && s.replies > 0, 'phone chat');
  await click("id('chat-reply-message')");
  assert.equal(await paste(page, 'native-message', LOGS), true);
  await reach((s) => s.banner && s.chips.length === 1, 'phone banner and chip');
  assert.equal(
    await drive.read(`const b=id('native-reply-banner').getBoundingClientRect();
      return hit(b.left+20,b.top+b.height/2,id('native-reply-banner'));`),
    '',
    'the banner is in view beside the focused field',
  );
  await shot('phone-1-composer');
  await click("id('native-paste-open')");
  await reach((s) => s.preview === LOGS, 'phone preview');
  await shot('phone-2-preview');
}

async function prove(ctx) {
  const other = await chat(ctx, 'reply-other', 'something else');
  const main = await chat(ctx, 'reply-main', 'Which log?');
  const linked = await chat(ctx, 'reply-link', `[peek-me](farmslot://view/${route(other)})`);
  log('chats seeded');
  await resize(ctx.page, 1280, 860, false);
  const sent = await composer(ctx, main, other);
  log('composer proven');
  await open(ctx, route(linked));
  const pin = await peekPin(ctx, linked, other);
  log('peek pin proven', JSON.stringify(pin));
  await newChat(ctx);
  log('New Chat proven');
  await phone(ctx, main);
  log('phone proven');
  return { sent, pin };
}

await runProof('apps/command-center/scripts/sessions-workbench-proof-fixture.mts', STATE, prove, {
  built: true,
});
