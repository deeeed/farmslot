// The message box with pasted texts, images and files as chips among its words, on the built
// bundle: a private gateway, local chats on the fixture runner, real clicks, keys, composition and
// file drops. Pastes are ClipboardEvents dispatched on the box: a real one would take over the
// operator's clipboard.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/ui/scripts/prove-inline-composer.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  inPage,
  log,
  open,
  reload,
  resize,
  runProof,
  temporary,
  until,
} from '../../scripts/lib/sessions-proof-stack.mjs';

const STATE = `const main=all.find(e=>e.tagName==='NATIVE-SESSION-VIEW'&&!e.hasAttribute('compact')&&shown(e));
  const field=id('native-message')??id('native-prompt');
  const chips=[...field?.querySelectorAll('[data-token]')??[]];
  const label=e=>e.querySelector('.token-label')?.textContent;
  const shownText=n=>n.nodeType===3?n.data:n.tagName==='BR'?'':label(n);
  return {main:main?.selectedId??'',error:text(id('native-error')),
    box:[...field?.childNodes??[]].map(shownText).join(''),
    labels:chips.map(label),statuses:chips.map(e=>e.dataset.status),
    thumbs:chips.filter(e=>e.querySelector('img')?.naturalWidth>0).length,
    caret:field?.selectionStart??-1,length:field?.value.length??0,
    strip:Boolean(id('native-attachment-strip')),
    disabled:Boolean(field?.disabled),
    focused:Boolean(field)&&field.getRootNode().activeElement===field,
    menu:Boolean(all.find(e=>e.classList?.contains('slash-menu')&&shown(e))),
    banner:text(id('native-reply-banner')),
    preview:id('native-paste-preview-text')?.textContent??'',
    image:(id('native-attachment-preview-image')?.naturalWidth??0)>0,
    wide:field?field.scrollWidth-field.clientWidth:0};`;

const WALL = Array.from({ length: 42 }, (_, index) => `  log line ${index + 1}`).join('\n');
const SEND = "named('BUTTON','Send')";
const route = (session) =>
  `#native?sessionId=${session.id}&executionNodeId=${session.executionNodeId}`;
const KEYS = {
  ArrowLeft: 37,
  ArrowRight: 39,
  Backspace: 8,
  Delete: 46,
  End: 35,
  Enter: 13,
  Escape: 27,
  Home: 36,
  i: 73,
  z: 90,
};

async function press(page, key, modifiers = 0) {
  const event = {
    key,
    code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
    windowsVirtualKeyCode: KEYS[key],
  };
  const text = key === 'Enter' ? { text: '\r' } : {};
  await page.session.call('Input.dispatchKeyEvent', {
    type: 'keyDown',
    modifiers,
    ...event,
    ...text,
  });
  await page.session.call('Input.dispatchKeyEvent', { type: 'keyUp', modifiers, ...event });
}
const write = (page, text) => page.session.call('Input.insertText', { text });

/** A PNG as a data URL, drawn in the page. */
const draw = (label) => `(()=>{const c=document.createElement('canvas');c.width=480;c.height=300;
  const g=c.getContext('2d');g.fillStyle='${label === 'before' ? '#a33' : '#283'}';
  g.fillRect(0,0,480,300);g.fillStyle='#fff';g.font='64px sans-serif';
  g.fillText('${label}',120,170);return c.toDataURL('image/png');})()`;

/** Pastes `{ 'text/plain': … }`, or an image with the word `picture` on it. */
const paste = (page, { data = {}, picture = '' }) =>
  page.evaluate(
    inPage(`const transfer=new DataTransfer();
      for(const [type,value] of Object.entries(${JSON.stringify(data)})) transfer.setData(type,value);
      if(${Boolean(picture)}){
        const bytes=Uint8Array.from(atob(${draw(picture)}.split(',')[1]),c=>c.charCodeAt(0));
        transfer.items.add(new File([bytes],'${picture}.png',{type:'image/png'}));
      }
      (id('native-message')??id('native-prompt')).dispatchEvent(new ClipboardEvent('paste',
        {clipboardData:transfer,bubbles:true,composed:true,cancelable:true}));`),
  );

/** Drops real files from disk on the message box, as a drag from the desktop does. */
async function drop({ page, drive }, files) {
  const { x, y } = await drive.read(`const b=(id('native-message')??id('native-prompt'))
    .getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2};`);
  const data = { items: [], files, dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop'])
    await page.session.call('Input.dispatchDragEvent', { type, x, y, data });
}

const submitted = async (ctx, session) =>
  (
    await ctx.call('native.session.read', {
      sessionId: session.id,
      executionNodeId: session.executionNodeId,
      limit: 100,
    })
  ).events.filter((event) => event.type === 'command.submitted');

async function chat(ctx, name) {
  const { session } = await until(() => ctx.create({ name }), name, 90_000);
  const target = { sessionId: session.id, executionNodeId: session.executionNodeId };
  await until(
    async () =>
      (await ctx.call('native.session.read', { ...target, limit: 5 })).session.state === 'idle',
    `${name} idle`,
    90_000,
  );
  return session;
}

/** Text contrast and chip border contrast against what is behind them, from computed styles. */
const CONTRAST = `const rgb=s=>s.match(/[\\d.]+/g).map(Number);
  const lum=c=>{const [r,g,b]=c.map(v=>{v/=255;return v<=.03928?v/12.92:((v+.055)/1.055)**2.4;});
    return .2126*r+.7152*g+.0722*b;};
  const ratio=(a,b)=>{const [x,y]=[lum(a),lum(b)].sort((p,q)=>q-p);return (x+.05)/(y+.05);};
  const field=id('native-message');const box=rgb(getComputedStyle(field).backgroundColor);
  return [...field.querySelectorAll('.token')].map(chip=>{const style=getComputedStyle(chip);
    const fill=rgb(style.backgroundColor);
    const texts=[...chip.querySelectorAll('.token-label,.token-status,button')]
      .map(e=>ratio(rgb(getComputedStyle(e).color).slice(0,3),fill));
    return {text:Math.min(...texts),border:ratio(rgb(style.borderTopColor),box)};});`;

async function mixed(ctx, session, name, files, sendKey) {
  const { page, drive } = ctx;
  const { click, reach, shot } = drive;
  await open({ page }, route(session));
  await reach((s) => s.main === session.id && s.length === 0, 'an empty box', 60_000);
  await click("id('native-message')");
  await write(page, 'Compare  and  using  please');
  await reach((s) => s.focused && s.caret === 27, 'typed text');

  // Every caret move below is a real key.
  for (let step = 0; step < 7; step += 1) await press(page, 'ArrowLeft');
  await paste(page, { data: { 'text/plain': WALL } });
  await reach(
    (s) => s.box === 'Compare  and  using [Pasted #1 · 42 lines] please' && s.focused,
    'a large paste mid-sentence',
  );
  // Back over the chip in one press, then to the gap after "and ".
  const { caret } = await drive.state();
  await press(page, 'ArrowLeft');
  await reach((s) => s.caret === 20 && caret > 21, 'one press crosses the chip');
  await press(page, 'ArrowRight');
  await reach((s) => s.caret === caret, 'and one press back');
  await press(page, 'ArrowLeft');
  for (let step = 0; step < 7; step += 1) await press(page, 'ArrowLeft');
  await paste(page, { picture: 'after' });
  await reach((s) => s.box.startsWith('Compare  and [Image #1] using'), 'a pasted image');
  await press(page, 'Home');
  for (let step = 0; step < 8; step += 1) await press(page, 'ArrowRight');
  await drop(ctx, files);
  const sentence = 'Compare [Image #1] and [Image #2] using [Pasted #1 · 42 lines] please';
  await reach(
    (s) => s.box === sentence && s.thumbs === 2 && s.statuses.every((x) => x !== 'uploading'),
    'a dropped image before it takes number 1',
  );
  assert.equal((await drive.state()).strip, false, 'no strip above the box');
  await shot(`${name}-1-inline-chips`);

  const contrast = await drive.read(CONTRAST);
  for (const chip of contrast)
    assert.ok(chip.text >= 4.5 && chip.border >= 3, `contrast ${JSON.stringify(chip)}`);

  await click("ids('native-paste-open')[0]");
  await reach((s) => s.preview === WALL, 'the paste in full');
  await shot(`${name}-2-paste-preview`);
  await click("id('native-paste-preview-close')");
  await click("ids('native-attachment-open')[0]");
  await reach((s) => s.image, 'the image in full');
  await shot(`${name}-3-image-preview`);
  await click("id('native-paste-preview-close')");
  await reach((s) => !s.image, 'preview closed');

  await stored(ctx);
  await reload({ page });
  await reach(
    (s) => s.box === sentence && s.thumbs === 2 && !s.statuses.includes('error') && !s.disabled,
    'text, chips, places and images survive a reload',
    60_000,
  );
  await shot(`${name}-4-after-reload`);

  await press(page, 'i');
  await reach((s) => s.focused && s.caret === s.length, 'the i key goes to the end of the draft');
  await press(page, 'Enter', 8);
  await write(page, 'Thanks');
  await reach((s) => s.box === `${sentence}\nThanks`, 'Shift+Enter is a new line');
  if (sendKey === 'Enter') await press(page, 'Enter');
  else {
    // The default leaves Enter to the text and sends with the Command key.
    await press(page, 'Enter');
    await reach((s) => s.box === `${sentence}\nThanks\n`, 'Enter is a new line too');
    await press(page, 'Backspace');
    await reach((s) => s.box === `${sentence}\nThanks`, 'and Backspace takes it back');
    assert.equal((await submitted(ctx, session)).length, 0, 'nothing was sent yet');
    await press(page, 'Enter', 4);
  }
  const [message] = await until(async () => {
    const sent = await submitted(ctx, session);
    return sent.length ? sent : null;
  }, 'the send shortcut');
  assert.equal(
    message.text,
    `Compare [Image #1] and [Image #2] using ${WALL} please\nThanks`,
    'each item where it stood',
  );
  assert.deepEqual(
    message.attachments.map((ref) => [ref.kind, ref.filename]),
    [
      ['image', 'before.png'],
      ['image', 'after.png'],
    ],
    'attachments in the order of their numbers',
  );
  await reach((s) => s.length === 0 && !s.labels.length, 'an empty box after the send');
  await shot(`${name}-5-sent`);
  return { text: message.text.replace(WALL, '<42 lines>'), contrast };
}

/** The typed draft is written a moment after typing stops. */
const stored = ({ page }) =>
  until(
    () =>
      page.evaluate(`Object.entries(localStorage).some(([key,value])=>key.includes('draft:')
        &&value.startsWith('Compare ')&&value.endsWith(' please')&&value.split('\uFFFC').length===7)`),
    'the stored draft',
  );

async function editing(ctx, session, notes) {
  const { page, drive } = ctx;
  const { click, reach, shot } = drive;
  await open({ page }, route(session));
  await reach((s) => s.main === session.id && s.length === 0, 'an empty box');
  await click("id('native-message')");

  await paste(page, { data: { 'text/html': '<b>bold</b> <i>x</i>', 'text/plain': 'bold x' } });
  await reach((s) => s.box === 'bold x', 'rich text comes in plain');
  assert.equal(await drive.read(`return id('native-message').children.length;`), 0);

  // Backspace and Delete take a chip whole; undo puts it back, preview and all.
  await paste(page, { picture: 'before' });
  await reach((s) => s.box === 'bold x[Image #1]' && s.thumbs === 1, 'an image after text');
  await press(page, 'Backspace');
  await reach((s) => s.box === 'bold x' && !s.labels.length, 'Backspace removes the chip');
  await press(page, 'z', 4);
  await reach((s) => s.box === 'bold x[Image #1]' && s.thumbs === 1, 'undo brings it back');
  await press(page, 'ArrowLeft');
  await press(page, 'Delete');
  await reach((s) => s.box === 'bold x', 'Delete removes the chip after the caret');
  await press(page, 'Backspace');
  await reach((s) => s.box === 'bold ', 'and Backspace a letter');
  await paste(page, { data: { 'text/plain': WALL } });
  await paste(page, { data: { 'text/plain': WALL } });
  await reach((s) => s.labels.length === 2 && s.labels[1].startsWith('[Pasted #2'), 'side by side');
  await press(page, 'ArrowLeft');
  await write(page, 'mid');
  await reach(
    (s) => s.box === 'bold [Pasted #1 · 42 lines]mid[Pasted #2 · 42 lines]',
    'typing between two chips',
  );
  await click("ids('native-paste-remove')[0]");
  await reach((s) => s.box === 'bold mid[Pasted #1 · 42 lines]' && s.focused, '× removes one');
  await write(page, '-');
  await reach((s) => s.box === 'bold -mid[Pasted #1 · 42 lines]', 'the caret stays where it was');

  await drop(ctx, [notes]);
  await reach((s) => s.labels.includes('[File #1: notes.md]'), 'a file that is not an image');
  await shot('desktop-6-file-chip');

  // Composition, with Enter as the send key: it confirms a candidate and must not send.
  await ctx.call('operator.prefs.set', { preferences: { 'chat.composer.shortcut': 'Enter' } });
  await until(
    () =>
      drive.read(`return all.find(e=>e.tagName==='NATIVE-SESSION-VIEW'&&shown(e))
        ?.composerShortcut==='Enter';`),
    'the Enter setting',
  );
  await page.evaluate(
    inPage(`id('native-message').value='';
    id('native-message').dispatchEvent(new Event('input',{bubbles:true}));`),
  );
  await reach((s) => s.labels.length === 2, 'items stay held when only text is cleared');
  await click("ids('native-paste-remove')[0]");
  await click("ids('native-attachment-remove')[0]");
  await reach((s) => !s.labels.length, 'both removed');
  await page.evaluate(
    inPage(`id('native-message').value='';
    id('native-message').dispatchEvent(new Event('input',{bubbles:true}));`),
  );
  await page.session.call('Input.imeSetComposition', {
    text: 'にほん',
    selectionStart: 3,
    selectionEnd: 3,
  });
  await reach((s) => s.box === 'にほん', 'composing');
  // The input method keeps the key's character, so only a keydown reaches the page.
  await page.evaluate(
    inPage(`id('native-message').addEventListener('keydown',
    (event)=>{globalThis.composingKey=event.key+event.isComposing;},{once:true});`),
  );
  const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
  await page.session.call('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...enter });
  await page.session.call('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
  assert.equal(await page.evaluate('globalThis.composingKey'), 'Entertrue');
  assert.equal((await submitted(ctx, session)).length, 0, 'Enter while composing does not send');
  await write(page, '日本');
  await reach((s) => s.box === '日本', 'composed text');
  await page.evaluate(inPage(`id('native-message').select();`));
  await press(page, 'Backspace');
  await reach((s) => s.length === 0, 'cleared');

  await write(page, '/');
  await reach((s) => s.menu, 'slash commands');
  await press(page, 'Escape');
  await reach((s) => !s.menu, 'Escape closes them');
  await press(page, 'Backspace');

  // Drafts saved before chips had places: a separate list, and text without tokens.
  await reach((s) => s.length === 0, 'empty again');
  await until(
    () =>
      page.evaluate(
        `!Object.keys(localStorage).some((key)=>/draft:/.test(key)&&localStorage[key])`,
      ),
    'no stored draft',
  );
  await page.evaluate(
    inPage(`const view=all.find(e=>e.tagName==='NATIVE-SESSION-VIEW'&&shown(e));
      localStorage.setItem(view.sessionKey('draft:'+view.selectedId),'old text');
      localStorage.setItem(view.sessionKey('draft-attachments:'+view.selectedId)+':pastes',
        JSON.stringify([{id:'legacy-1',text:${JSON.stringify(WALL)}}]));`),
  );
  // Leave without the page writing its own empty draft over them.
  await reload({ page });
  await reach((s) => s.box === '[Pasted #1 · 42 lines]\n\nold text', 'an older draft', 60_000);
  await click(SEND);
  await until(
    async () => (await submitted(ctx, session)).at(-1)?.text === `${WALL}\n\nold text`,
    'sent as it would have been',
  );
}

async function newChat(ctx) {
  const { page, drive } = ctx;
  await open({ page }, '#native');
  await until(() => drive.read(`return Boolean(id('native-prompt'));`), 'New Chat', 60_000);
  await drive.click("id('native-prompt')");
  await write(page, 'Read ');
  await paste(page, { data: { 'text/plain': WALL } });
  await write(page, ' now');
  await drive.reach((s) => s.box === 'Read [Pasted #1 · 42 lines] now', 'New Chat has them too');
  await drive.shot('phone-6-new-chat');
}

async function prove(ctx) {
  const { page } = ctx;
  const image = path.join(temporary, 'before.png');
  const data = await page.evaluate(draw('before'));
  writeFileSync(image, Buffer.from(data.split(',')[1], 'base64'));
  const notes = path.join(temporary, 'notes.md');
  writeFileSync(notes, '# Notes\n');
  const [wide, narrow, edits] = [
    await chat(ctx, 'inline-wide'),
    await chat(ctx, 'inline-narrow'),
    await chat(ctx, 'inline-edits'),
  ];
  log('chats ready');
  await resize(page, 1440, 900, false);
  const desktop = await mixed(ctx, wide, 'desktop', [image], 'default');
  log('1440 proven');
  await editing(ctx, edits, notes);
  log('editing proven');
  await resize(page, 390, 844, true);
  const phone = await mixed(ctx, narrow, 'phone', [image], 'Enter');
  log('390 proven');
  await newChat(ctx);
  log('New Chat proven');
  return { desktop, phone };
}

await runProof('apps/command-center/scripts/sessions-workbench-proof-fixture.mts', STATE, prove, {
  built: true,
});
