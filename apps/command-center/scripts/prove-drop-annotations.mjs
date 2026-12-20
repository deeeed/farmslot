// Review notes on drops, end to end on the built bundle at 1280x860 and 375x812: a private gateway,
// local native chats on the fixture runner, and real pointer and key input. Proves markdown notes
// (block `+` and selection), pins and boxes over a sandboxed HTML drop with the layer out of the way
// when off, edit / delete / undo / Copy as Markdown, and Send to a session: the exact
// `native.session.send` frame, the message queued in the chat, and notes kept when the send fails.
// Covers the Drops page and the preview beside Chat.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-drop-annotations.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';

import { log, open, resize, runProof, until } from './lib/sessions-proof-stack.mjs';
import { DROPS, pushDrops } from './drop-preview-proof-fixture.mjs';

const SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox';
const REVIEW = [
  '# Release plan',
  '',
  'We ship the annotation tray on Friday after the proof passes.',
  '',
  '## Risks',
  '',
  'The overlay could block links inside the drop when annotate mode is off.',
  '',
  '- keep the sandbox unchanged',
  '- no new gateway methods',
].join('\n');

const STATE = `const host=all.find(e=>(e.tagName==='CLIPBOARD-PANEL'||e.tagName==='WORKSPACE-DROP-PREVIEW')&&shown(e));
  const r=host?.shadowRoot;const q=s=>r?.querySelector(s);const qa=s=>[...(r?.querySelectorAll(s)??[])];
  const layer=q('[data-testid=dn-layer]');const frame=q('iframe');
  const bar=q('.preview-bar')?.getBoundingClientRect();
  return {host:host?.tagName??'',
    md:Boolean(q('.md-doc-rendered:not([hidden]) p')),frame:Boolean(frame),sandbox:frame?.getAttribute('sandbox')??'',
    annotate:Boolean(id('dn-annotate')),active:id('dn-annotate')?.getAttribute('aria-pressed')==='true',
    mode:layer?.dataset.mode??'',layerEvents:layer?getComputedStyle(layer).pointerEvents:'',
    trigger:q('.dn-trigger')?.textContent.trim()??'',composer:Boolean(q('[data-testid=dn-composer]')),
    notes:qa('[data-testid=dn-note]').map(e=>text(e)),count:text(q('[data-testid=dn-count]')),
    noted:qa('.md-doc-rendered [data-dn-notes]').map(e=>e.dataset.dnNotes),
    pins:qa('.dn-layer .dn-pin').length,boxes:qa('.dn-layer .dn-box').length,
    notice:text(q('[data-testid=dn-notice]')),error:text(q('[data-testid=dn-error]')),
    target:q('[data-testid=dn-target]')?.selectedOptions[0]?.textContent.trim()??'',
    send:text(q('[data-testid=dn-send]')),sendDisabled:Boolean(q('[data-testid=dn-send]')?.disabled),
    trayBelow:(()=>{const t=q('.dn-tray')?.getBoundingClientRect(),g=q('.dn-stage')?.getBoundingClientRect();return Boolean(t&&g&&t.top>=g.bottom-1);})(),layerHeight:layer?Math.round(layer.getBoundingClientRect().height):0,
    fullscreen:all.some(e=>e.tagName==='PREVIEW-FULLSCREEN-FRAME'&&e.hasAttribute('fullscreen')),
    offscreen:qa('.dn-tray button,.dn-tray select,.preview-bar .btn').filter(e=>shown(e)&&e.getBoundingClientRect().right>innerWidth+1).map(e=>text(e)),
    barWidth:bar?Math.round(bar.right):0,steps:history.length};`;

/** A point inside the on-screen part of an element of the shown drop host (shadow root `r`). */
const pointIn = (drive, expr, fx = 0.5, fy = 0.5) =>
  until(
    () =>
      drive.read(`const host=all.find(e=>(e.tagName==='CLIPBOARD-PANEL'||e.tagName==='WORKSPACE-DROP-PREVIEW')&&shown(e));
        const r=host?.shadowRoot;const e=r&&(${expr});if(!e)return null;e.scrollIntoView?.({block:'nearest'});
        const b=e.getBoundingClientRect();const top=Math.max(b.top,0),bottom=Math.min(b.bottom,innerHeight);
        if(!b.width||bottom-top<4)return null;
        return {x:Math.round(b.left+b.width*${fx}),y:Math.round(top+(bottom-top)*${fy})};`),
    expr,
  );

function input(page) {
  const mouse = (type, { x, y }, extra = {}) =>
    page.session.call('Input.dispatchMouseEvent', { type, x, y, button: 'left', ...extra });
  const drag = async (from, to) => {
    await mouse('mouseMoved', from);
    await mouse('mousePressed', from, { clickCount: 1, buttons: 1 });
    for (const share of [0.25, 0.5, 0.75, 1])
      await mouse(
        'mouseMoved',
        { x: from.x + (to.x - from.x) * share, y: from.y + (to.y - from.y) * share },
        { buttons: 1 },
      );
    await mouse('mouseReleased', to, { clickCount: 1 });
  };
  const key = async (name, code, keyCode, modifiers = 0, commands) => {
    const event = { key: name, code, windowsVirtualKeyCode: keyCode, modifiers };
    if (commands) event.commands = commands;
    await page.session.call('Input.dispatchKeyEvent', { type: 'keyDown', ...event });
    await page.session.call('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
  };
  const type = (text) => page.session.call('Input.insertText', { text });
  /** Rests the pointer on a spot: there, then a pixel over, as a hand would. */
  const hover = async (point) => {
    await mouse('mouseMoved', point);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await mouse('mouseMoved', { x: point.x + 1, y: point.y });
  };
  const tap = async (point) => {
    await mouse('mouseMoved', point);
    await mouse('mousePressed', point, { clickCount: 1, buttons: 1 });
    await mouse('mouseReleased', point, { clickCount: 1 });
  };
  return { mouse, drag, key, type, hover, tap };
}

/** Every `native.session.send` request the page puts on its gateway socket. */
async function watchSends(page) {
  const sends = [];
  await page.session.call('Network.enable');
  page.session.on('Network.webSocketFrameSent', ({ response }) => {
    let frame;
    try {
      frame = JSON.parse(response.payloadData);
    } catch {
      return; // Binary or non-JSON frames are not requests.
    }
    if (frame?.method === 'native.session.send') sends.push(frame.params);
  });
  return sends;
}

async function shot(drive, name) {
  await drive.shot(name);
  assert.deepEqual((await drive.state()).offscreen, [], `${name}: controls inside the viewport`);
}

async function writeNote(drive, keys, text, { ctrlEnter }) {
  await drive.reach((s) => s.composer, 'composer open');
  await drive.click("id('dn-composer')");
  await keys.type(text);
  if (ctrlEnter) await keys.key('Enter', 'Enter', 13, 2);
  else await drive.click("id('dn-save')");
  return drive.reach((s) => !s.composer && s.notes.some((n) => n.includes(text)), `note "${text}"`);
}

/** Markdown on the Drops page: block `+`, selection, edit, delete, undo, copy, Escape, send. */
async function markdownNotes(ctx, name, ids, author) {
  const { page, drive, keys, sends, call } = ctx;
  await open({ page }, `#drops?drop=${ids['proof-review']}`);
  await drive.reach((s) => s.md && s.annotate, `${name} markdown drop`);
  const before = await drive.state();
  assert.deepEqual([before.active, before.notes.length], [false, 0], 'annotate starts off, quiet');
  await drive.click("id('dn-annotate')");
  await drive.reach((s) => s.active, 'annotate on');

  // Hovering a block offers `+` beside it.
  await keys.hover(await pointIn(drive, "r.querySelector('.md-doc-rendered p')"));
  await drive.reach((s) => s.trigger === '+', 'block +');
  await drive.click("id('dn-block-note')");
  await writeNote(drive, keys, 'Friday is too early', { ctrlEnter: true });

  // Selecting words in the risks paragraph offers `Add note` under them.
  const risk = "[...r.querySelectorAll('.md-doc-rendered p')][1]";
  await keys.drag(await pointIn(drive, risk, 0.02, 0.3), await pointIn(drive, risk, 0.35, 0.3));
  await drive.reach((s) => s.trigger === 'Add note', 'selection trigger');
  await drive.click("id('dn-selection-note')");
  const two = await writeNote(drive, keys, 'Prove links pass through', { ctrlEnter: false });
  assert.equal(two.count, '2');
  assert.match(two.notes[0], /Section "Release plan".*We ship the annotation tray on Friday/);
  assert.match(two.notes[1], /Section "Risks" “[^”]*overlay co[^”]*”/);
  assert.deepEqual(two.noted, ['1', '2'], 'noted blocks are marked in the document');
  await shot(drive, `${name}-1-markdown-notes`);

  // Edit, delete, undo.
  await drive.click("ids('dn-note-edit')[0]");
  const editing = await drive.reach((s) => s.composer, 'edit composer');
  assert.equal(editing.sendDisabled, true, 'no send while a note is open');
  await keys.key('a', 'KeyA', 65, 0, ['selectAll']);
  await keys.type('Friday is too early; ship Monday');
  await keys.key('Enter', 'Enter', 13, 2);
  await drive.reach((s) => !s.composer && s.notes[0].includes('ship Monday'), 'edited note');
  await drive.click("ids('dn-note-delete')[1]");
  await drive.reach((s) => s.notes.length === 1, 'deleted note');
  await drive.click("id('dn-undo')");
  await drive.reach((s) => s.notes.length === 2, 'undone delete');

  // Escape cancels an open note, then leaves annotate mode.
  await keys.hover(await pointIn(drive, "r.querySelector('.md-doc-rendered ul')"));
  await drive.reach((s) => s.trigger === '+', 'list +');
  await drive.click("id('dn-block-note')");
  await drive.reach((s) => s.composer, 'third composer');
  await keys.key('Escape', 'Escape', 27);
  await drive.reach((s) => !s.composer && s.active && s.notes.length === 2, 'Escape cancels note');
  await keys.key('Escape', 'Escape', 27);
  await drive.reach((s) => !s.active && s.notes.length === 2, 'Escape leaves annotate');

  await drive.click("id('dn-copy')");
  await drive.reach((s) => s.notice === 'Copied as Markdown', 'copied');

  // The drop's author (source = its chat's name) is the default target.
  const ready = await drive.reach((s) => s.target.startsWith('drop-author'), 'author target');
  assert.equal(ready.send, 'Send 2 notes');
  const sent = sends.length;
  await drive.click("id('dn-send')");
  const done = await drive.reach((s) => s.notes.length === 0, 'sent and cleared');
  assert.match(done.notice, /^Sent 2 notes to drop-author/);
  assert.equal(sends.length, sent + 1);
  const params = sends.at(-1);
  assert.deepEqual(Object.keys(params).sort(), [
    'commandId',
    'executionNodeId',
    'sessionId',
    'text',
  ]);
  assert.deepEqual([params.sessionId, params.executionNodeId], [author.id, 'local']);
  assert.equal('delivery' in params, false, 'queued: no steer');
  assert.match(params.text, /^Review notes on drop "Proof review" \(`\/proof-review` · http/);
  assert.match(
    params.text,
    /\n1\. Section "Release plan"\n {3}> We ship .*\n {3}Friday is too early; ship Monday\n/,
  );
  assert.match(
    params.text,
    /\n2\. Section "Risks"\n {3}> .*overlay co.*\n {3}Prove links pass through$/,
  );
  await until(
    async () =>
      JSON.stringify(
        await call('native.session.read', {
          sessionId: author.id,
          executionNodeId: 'local',
          limit: 200,
        }),
      ).includes('ship Monday'),
    'review reached the author chat',
  );
  await shot(drive, `${name}-2-markdown-sent`);
  log(`${name} markdown notes`, JSON.stringify({ params }));
  return params;
}

/** HTML beside Chat: pin and box over the sandboxed frame, links pass through when off, send. */
async function overlayNotes(ctx, name, beside) {
  const { page, drive, keys, sends, call } = ctx;
  await open(
    { page },
    `#native?sessionId=${beside.id}&executionNodeId=local&nativeDrop=proof-board`,
  );
  const opened = await drive.reach(
    (s) => s.host === 'WORKSPACE-DROP-PREVIEW' && s.frame,
    `${name} board`,
  );
  assert.deepEqual([opened.sandbox, opened.mode, opened.layerEvents], [SANDBOX, 'off', 'none']);
  await new Promise((resolve) => setTimeout(resolve, 400)); // The sandboxed page paints in its own process.
  // The note refused at the last size is still in this drop's draft.
  for (let left = opened.notes.length; left > 0; left--) {
    await drive.click("id('dn-note-delete')");
    await drive.reach((s) => s.notes.length === left - 1, 'kept note deleted');
  }
  // The board's own link, near the top of the frame; buttons above it move as modes change.
  const linkPoint = async () => {
    const point = await pointIn(drive, "r.querySelector('iframe')", 0.3, 0);
    return { x: point.x, y: point.y + 30 };
  };

  await drive.click("id('dn-annotate')");
  const on = await drive.reach((s) => s.mode === 'pin' && s.layerEvents === 'auto', 'pin mode');
  let link = await linkPoint();
  // While annotating, a click on the drop's link places a pin instead of following it.
  await keys.tap(link);
  const composing = await drive.reach((s) => s.composer, 'pin composer');
  assert.equal(composing.layerHeight, on.layerHeight, 'the open note leaves the frame size alone');
  await writeNote(drive, keys, 'Make this link a button', { ctrlEnter: true });
  assert.equal((await drive.state()).steps, on.steps, 'the layer took the click, not the frame');

  await drive.click("id('dn-shape-box')");
  const from = await pointIn(drive, "r.querySelector('[data-testid=dn-layer]')", 0.2, 0.12);
  const to = await pointIn(drive, "r.querySelector('[data-testid=dn-layer]')", 0.7, 0.3);
  await keys.drag(from, to);
  const boxed = await writeNote(drive, keys, 'Heading needs contrast', { ctrlEnter: false });
  assert.deepEqual([boxed.pins, boxed.boxes, boxed.sandbox], [1, 1, SANDBOX]);
  assert.match(boxed.notes[0], /Pin at \d/);
  assert.match(boxed.notes[1], /Box at .* wide × .* tall/);
  await shot(drive, `${name}-3-overlay-notes`);

  // Off again: pins stay, the layer lets the drop's own link through.
  await drive.click("id('dn-annotate')");
  const off = await drive.reach(
    (s) => s.mode === 'off' && s.layerEvents === 'none',
    'annotate off',
  );
  assert.deepEqual([off.trayBelow, off.pins, off.boxes], [true, 0, 0], 'off: tray below, no marks');
  link = await linkPoint();
  // The pointer rests on the link first: the frame's process hit-tests only after the layer let go.
  await keys.hover(link);
  await keys.tap(link);
  await drive.reach((s) => s.steps === off.steps + 1, 'link inside the drop followed');

  // Beside Chat, the review goes to that chat.
  const ready = await drive.reach((s) => s.target.startsWith('chat-beside'), 'beside target');
  assert.equal(ready.send, 'Send 2 notes');
  const sent = sends.length;
  await drive.click("id('dn-send')");
  await drive.reach((s) => s.notes.length === 0 && /^Sent 2 notes/.test(s.notice), 'overlay sent');
  const params = sends.at(-1);
  assert.equal(sends.length, sent + 1);
  assert.deepEqual(
    [params.sessionId, params.executionNodeId, 'delivery' in params],
    [beside.id, 'local', false],
  );
  assert.match(params.text, /Pins and boxes are relative to the visible preview/);
  assert.match(
    params.text,
    /1\. Pin at .*\n {3}Make this link a button\n2\. Box at .*\n {3}Heading needs contrast$/,
  );

  // A send the gateway refuses keeps the notes and says so.
  await drive.click("id('dn-annotate')");
  await drive.click("id('dn-shape-pin')");
  await drive.reach((s) => s.mode === 'pin', 'annotate again, pin');
  link = await linkPoint();
  await keys.tap(link);
  await writeNote(drive, keys, 'Kept on failure', { ctrlEnter: true });
  await call('native.session.close', { sessionId: beside.id, executionNodeId: 'local' });
  await until(
    async () =>
      ['closed', 'failed'].includes(
        (
          await call('native.session.read', {
            sessionId: beside.id,
            executionNodeId: 'local',
            limit: 1,
          })
        ).session.state,
      ),
    'beside chat closed',
  );
  await drive.click("id('dn-send')");
  const failed = await drive.reach((s) => s.error && !s.send.startsWith('Sending'), 'send refused');
  assert.match(
    failed.error,
    /^Not confirmed: .*Your notes are kept; sending again will not duplicate it\.$/,
  );
  assert.deepEqual([failed.notes.length, failed.count], [1, '1']);
  // Sending the same review again reuses its command id, so it can never arrive twice.
  const tries = sends.length;
  await drive.click("id('dn-send')");
  await until(() => sends.length === tries + 1, 'retry frame');
  await drive.reach((s) => s.error && !s.send.startsWith('Sending'), 'retry refused');
  assert.equal(sends.at(-1).commandId, sends.at(-2).commandId, 'retry reuses the command id');
  assert.equal(sends.at(-1).text, sends.at(-2).text);
  await shot(drive, `${name}-4-send-refused`);
  if (name === 'desktop') await escapeInFullscreen(drive, keys, linkPoint);
  log(`${name} overlay notes`, JSON.stringify({ params, error: failed.error }));
  return { params, error: failed.error };
}

/** In fullscreen, Escape closes the open note first, then annotate mode, then fullscreen. */
async function escapeInFullscreen(drive, keys, linkPoint) {
  await drive.click("id('workspace-drop-fullscreen')");
  await drive.reach((s) => s.fullscreen && s.mode === 'pin', 'fullscreen while annotating');
  await keys.tap(await linkPoint());
  await drive.reach((s) => s.composer && s.fullscreen, 'note open in fullscreen');
  const escape = () => keys.key('Escape', 'Escape', 27);
  await escape();
  await drive.reach((s) => !s.composer && s.active && s.fullscreen, 'Escape closes the note only');
  await escape();
  await drive.reach((s) => !s.active && s.fullscreen, 'Escape leaves annotate, stays fullscreen');
  await escape();
  await drive.reach((s) => !s.fullscreen, 'Escape leaves fullscreen');
}

async function prove({ page, drive, call, create, client }) {
  const author = await until(() => create({ name: 'drop-author' }), 'author chat', 60_000);
  const ids = await pushDrops(client);
  const review = await call('drop.push', {
    kind: 'artifact',
    label: 'Proof review',
    slug: 'proof-review',
    source: 'drop-author',
    artifact: {
      contentType: 'text/markdown',
      contentBase64: Buffer.from(REVIEW).toString('base64'),
    },
  });
  ids['proof-review'] = review.drop.id;
  assert.ok(DROPS.some((drop) => drop.slug === 'proof-board'));
  const ctx = { page, drive, call, keys: input(page), sends: await watchSends(page) };
  const results = {};
  for (const [name, width, height, mobile] of [
    ['desktop', 1280, 860, false],
    ['phone', 375, 812, true],
  ]) {
    await resize(page, width, height, mobile);
    const { session: beside } = await until(
      () => create({ name: 'chat-beside' }),
      'beside chat',
      60_000,
    );
    results[name] = {
      markdown: await markdownNotes(ctx, name, ids, author.session),
      overlay: await overlayNotes(ctx, name, beside),
    };
  }
  return results;
}

await runProof('apps/command-center/scripts/sessions-workbench-proof-fixture.mts', STATE, prove, {
  built: true,
});
