// Files on queued messages, end to end on the built bundle: a private gateway, the fixture runner
// held mid-turn, real pointer, key and file input. This tab's image and another client's files show
// in the queue, open in the preview, come back from the host after a reload, and leave the receipt
// once the message runs. The host's bytes are refused without a sign-in, and for any other id.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-queued-attachments.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { png } from './lib/proof-png.mts';
import {
  inPage,
  log,
  open,
  reload,
  resize,
  runProof,
  temporary,
  until,
  url,
} from './lib/sessions-proof-stack.mjs';
import { keyboard } from './lib/sidebar-close-keys-page.mjs';

const CHUNK = 256 * 1024;
const READ = 'native.session.attachment.read';

const STATE = `const view=all.find(e=>e.tagName==='NATIVE-SESSION-VIEW');
  const app=document.querySelector('farm-app');
  const deep=r=>{const a=r.activeElement;return a?.shadowRoot?.activeElement?deep(a.shadowRoot):a;};
  const at=deep(document);const dialog=id('attachment-preview');const image=id('attachment-preview-image');
  const link=id('attachment-preview-download');
  return {selected:view?.selectedId??'',connected:app?.connection==='connected',
    turn:view?.session?.state??'',composer:id('native-message')?.value??null,
    canSend:Boolean(id('native-send')&&!id('native-send').disabled),
    rows:ids('native-queued-item').map(row=>{const list=row.querySelector('native-queued-attachments');
      return {fits:[...row.querySelectorAll('*'),...(list?.shadowRoot?.querySelectorAll('button')??[])].every(e=>e.getBoundingClientRect().right<=row.getBoundingClientRect().right),
        text:text(row.querySelector('.queued-preview')),other:Boolean(row.querySelector('[data-testid=native-queued-origin]')),
        pill:text(row.querySelector('[data-testid=native-queued-attachments]:not(native-queued-attachments *)')),
        files:[...(list?.shadowRoot?.querySelectorAll('button')??[])].map(b=>({name:text(b.querySelector('.name')),kind:b.dataset.kind,
          thumb:b.querySelector('img')?.naturalWidth??0,focused:b===at}))};}),
    preview:dialog?{name:text(id('attachment-preview-name')),meta:text(id('attachment-preview-meta')),
      image:image?[image.naturalWidth,image.naturalHeight]:null,details:text(id('attachment-preview-details')),
      download:link?.download??'',error:text(id('attachment-preview-error')),focus:at?.dataset?.testid??'',
      fits:dialog.getBoundingClientRect().right<=innerWidth&&dialog.getBoundingClientRect().bottom<=innerHeight}:null,
    /* The dialog hides before its close handler has run; only the removed element is closed. */
    closed:!document.querySelector('native-attachment-preview'),
    sent:all.filter(e=>e.classList?.contains('msg-att-thumb')&&shown(e)).map(e=>[e.alt,e.naturalWidth])};`;

const file = (name) =>
  `all.filter(e=>e.tagName==='NATIVE-QUEUED-ATTACHMENTS').flatMap(e=>[...e.shadowRoot.querySelectorAll('button')]).find(b=>text(b).includes('${name}'))`;

/** Another client: uploads over the RPC and sends with only the ids. */
async function sendFrom(client, sessionId, text, files) {
  const attachments = [];
  for (const { filename, mimeType, bytes } of files) {
    const attachmentId = randomUUID();
    const chunkCount = Math.ceil(bytes.length / CHUNK);
    for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1)
      await client.call('native.session.attachment.upload', {
        sessionId,
        attachmentId,
        filename,
        mimeType,
        byteLength: bytes.length,
        chunkIndex,
        chunkCount,
        contentBase64: bytes
          .subarray(chunkIndex * CHUNK, (chunkIndex + 1) * CHUNK)
          .toString('base64'),
      });
    attachments.push({ attachmentId });
  }
  const commandId = randomUUID();
  await client.call('native.session.send', { sessionId, commandId, text, attachments });
  return { commandId, attachments };
}

/** The gateway's answer to a request on a socket that never signed in. */
function askSignedOut(params) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.onopen = () =>
      socket.send(JSON.stringify({ type: 'req', id: 'signed-out', method: READ, params }));
    socket.onmessage = ({ data }) => {
      const answer = JSON.parse(data);
      if (answer.id !== 'signed-out') return;
      socket.close();
      resolve(answer);
    };
    socket.onclose = ({ code, reason }) => resolve({ closed: code, reason });
    socket.onerror = () => reject(new Error('The signed-out socket failed'));
  });
}

async function prove(ctx) {
  const { client, create, page, drive } = ctx;
  const { reach, click, shot } = drive;
  const keys = keyboard(page);
  await resize(page, 1440, 900, false);

  const cwd = path.join(temporary, 'chat');
  mkdirSync(cwd);
  // The fixture runner then holds each turn until its release file appears.
  writeFileSync(path.join(cwd, '.manual-turns'), '');
  const { session } = await until(() => create({ name: 'files', cwd }), 'the chat', 90_000);
  await open(ctx, `#native?sessionId=${session.id}&executionNodeId=local`);
  await reach((s) => s.selected === session.id && s.connected && s.composer !== null, 'the chat');
  const say = async (text) => {
    await drive.type("id('native-message')", text);
    await reach((s) => s.composer?.endsWith(text) && s.canSend, `"${text}" can be sent`);
    await click("id('native-send')");
    await reach((s) => s.composer === '', `"${text}" left the composer`);
  };
  await say('hold this turn');
  await reach((s) => s.turn === 'running', 'a running turn');
  await until(() => existsSync(path.join(cwd, '.turn-ready')), 'the runner to hold the turn');

  // Every read of a file's bytes, off the page's own connection.
  let reads = 0;
  await page.session.call('Network.enable');
  page.session.on('Network.webSocketFrameSent', ({ response }) => {
    if (response.payloadData.includes(`"${READ}"`)) reads += 1;
  });

  const shotFile = path.join(temporary, 'mine.png');
  writeFileSync(shotFile, png([30, 90, 160], 0.6));
  const { result } = await page.session.call('Runtime.evaluate', {
    expression: inPage("return all.find(e=>e.dataset?.testid==='native-attachment-input');"),
  });
  await page.session.call('DOM.setFileInputFiles', {
    objectId: result.objectId,
    files: [shotFile],
  });
  await say('look at this');
  const [mine] = (await reach((s) => s.rows[0]?.files[0]?.thumb === 240, 'my thumbnail')).rows;
  assert.deepEqual([mine.other, mine.pill, mine.files.length], [false, '', 1]);
  assert.equal(reads, 0, "this tab's own preview needs no read");
  await shot('1-queued-desktop');
  log('queued in this tab');

  const previewed = async (name, label) => {
    await click(file(name));
    const { preview } = await reach(
      (s) => s.preview?.name === name && (s.preview.image?.[0] || s.preview.details),
      label,
    );
    assert.deepEqual(
      [preview.focus, preview.fits, preview.error],
      ['attachment-preview-close', true, ''],
    );
    assert.equal(preview.download, name);
    return preview;
  };
  const backTo = (name, how) =>
    reach(
      (s) => s.closed && s.rows.some((r) => r.files.some((f) => f.name === name && f.focused)),
      `${how} closes the preview and returns the focus`,
    );
  const full = await previewed('mine.png', 'the full image');
  assert.deepEqual(full.image, [240, 420]);
  assert.match(full.meta, /^image\/png · /);
  await shot('2-preview-desktop');
  await keys.press('Escape');
  const after = await backTo('mine.png', 'Escape');
  assert.equal(after.turn, 'running', 'Escape reached nothing below the preview');
  assert.equal(after.rows.length, 1);
  await keys.press('Enter');
  await reach((s) => s.preview?.image?.[0] === 240, 'the preview from the keyboard');
  for (const type of ['mousePressed', 'mouseReleased'])
    await page.session.call('Input.dispatchMouseEvent', {
      type,
      x: 5,
      y: 5,
      button: 'left',
      clickCount: 1,
    });
  await backTo('mine.png', 'the backdrop');
  log('preview, Escape, backdrop and focus');

  // Two pieces: anything after an image's end marker is ignored by the browser.
  const big = Buffer.concat([png([150, 60, 40], 0.3), Buffer.alloc(CHUNK)]);
  const theirs = await sendFrom(client, session.id, 'from my phone', [
    { filename: 'phone.png', mimeType: 'image/png', bytes: big },
    { filename: 'notes.md', mimeType: 'text/markdown', bytes: Buffer.from('# Notes\n') },
  ]);
  const both = await reach((s) => s.rows[1]?.files[0]?.thumb === 240, "another client's files");
  assert.equal(both.rows[1].other, true);
  assert.deepEqual(
    both.rows[1].files.map((f) => [f.name, f.kind, f.thumb]),
    [
      ['phone.png', 'image', 240],
      ['notes.md', 'document', 0],
    ],
  );
  assert.equal(reads, 2, 'the image came in two pieces; the note is read only when opened');
  const note = await previewed('notes.md', 'the details of a note');
  assert.match(note.meta, /^text\/markdown · 8 B$/);
  await shot('3-document-desktop');
  await click("id('attachment-preview-close')");
  await backTo('notes.md', 'Close');
  log('another client');

  // A reload has no local image left: the same rows are drawn from the receipts alone.
  reads = 0;
  await reload(ctx);
  const restored = await reach(
    (s) => s.rows.length === 2 && s.rows.every((r) => r.files[0]?.thumb === 240),
    'both thumbnails after a reload',
  );
  assert.equal(restored.rows[0].files[0].name, 'mine.png');
  assert.equal(reads, 3, 'one piece for one image, two for the other');
  assert.deepEqual((await previewed('mine.png', 'the image from the host')).image, [240, 420]);
  await keys.press('Escape');
  await backTo('mine.png', 'Escape');
  await shot('4-reloaded-desktop');
  log('reload');

  const receipts = async () =>
    (await client.call('native.session.read', { sessionId: session.id })).commands;
  const waiting = (await receipts()).find((each) => each.commandId === theirs.commandId);
  assert.deepEqual(
    waiting.attachmentRefs.map((ref) => Object.keys(ref).sort()),
    Array(2).fill(['attachmentId', 'byteLength', 'filename', 'kind', 'mimeType']),
  );
  const target = { sessionId: session.id, chunkIndex: 0, ...theirs.attachments[0] };
  const refused = await askSignedOut(target);
  assert.ok(refused.closed || refused.ok === false, JSON.stringify(refused));
  assert.ok(!JSON.stringify(refused).includes('contentBase64'));
  for (const attachmentId of ['../../host.json', '/etc/hosts', randomUUID()])
    await assert.rejects(client.call(READ, { ...target, attachmentId }), /missing or expired/);
  await assert.rejects(client.call(READ, { ...target, chunkIndex: 2 }), /outside 0\.\.1/);
  log('refusals', JSON.stringify(refused));

  await resize(page, 390, 844, true);
  // A file alone, under the long name a screenshot gets: its actions stay inside the row.
  await sendFrom(client, session.id, '', [
    {
      filename: `Screenshot ${'9'.repeat(40)}.png`,
      mimeType: 'image/png',
      bytes: png([20, 120, 60], 0.5),
    },
  ]);
  const phone = await reach((s) => s.rows[2]?.files[0]?.thumb === 240, 'the queue on a phone');
  assert.deepEqual(
    phone.rows.map((row) => row.fits),
    [true, true, true],
  );
  await shot('5-queued-phone');
  await click("ids('native-queued-item')[2].querySelector('[data-testid=native-queued-cancel]')");
  await reach((s) => s.rows.length === 2, 'the file alone cancelled');
  await previewed('phone.png', 'the preview on a phone');
  await shot('6-preview-phone');

  // The message leaves the queue under its open preview, which stays until it is closed.
  const release = () =>
    writeFileSync(path.join(cwd, readFileSync(path.join(cwd, '.turn-ready'), 'utf8')), '');
  release();
  await reach((s) => s.rows.length === 1 && s.preview?.image, 'the first message running');
  await keys.press('Escape');
  await backTo('phone.png', 'Escape, once the row moved up,');
  await until(() => existsSync(path.join(cwd, '.turn-ready')), 'the second turn');
  release();
  const { sent } = await reach((s) => !s.rows.length && s.sent.length === 2, 'both sent');
  assert.deepEqual(
    sent,
    [
      ['mine.png', 240],
      ['phone.png', 240],
    ],
    'the sent turns still show the images',
  );
  for (const receipt of await receipts())
    assert.deepEqual([receipt.attachmentRefs, receipt.attachmentCount], [undefined, undefined]);
  await shot('7-sent-phone');
  await until(() => existsSync(path.join(cwd, '.turn-ready')), 'the third turn');
  release();
  await reach((s) => s.turn === 'idle', 'every turn finished');
  log('sent');
  return { refused, sent };
}

await runProof('apps/command-center/scripts/sessions-workbench-proof-fixture.mts', STATE, prove, {
  built: true,
});
