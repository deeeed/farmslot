// Drop revisions and the Mermaid editor, end to end at 1280x860 and 375x812: a private gateway, a
// local native chat on the fixture runner, and real pointer and key input. Proves drop.compare over
// the wire (A, A, B; stale and swapped pairs refused), stepping through escaped changes without
// running old markup, live diagram preview, a syntax error that keeps the draft, one proposal
// message, and a republish that makes an open edit stale.
// The proof mounts <drop-changes-view> and <drop-diagram-editor> itself, over the Drops page, and
// hands them the drops the gateway lists, as a preview that hosts them would.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-drop-revisions.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';

import { log, open, resize, runProof, until } from './lib/sessions-proof-stack.mjs';

const filler = Array.from({ length: 30 }, (_, index) => `<p>Line ${index}</p>`);
const page = (title, end) =>
  [
    '<!doctype html>',
    `<h1>${title}</h1>`,
    `<script>window.top.dropRan = '${title}'</script>`,
    `<img src=x onerror="window.dropRan='${title}'">`,
    ...filler,
    `<footer>${end}</footer>`,
  ].join('\n');
const A = page('Board A', 'old');
const B = page('Board B', 'new');
const plan = (edge) =>
  `# Plan\n\n\`\`\`mermaid\nflowchart TD\n  A[Start] --> B[${edge}]\n\`\`\`\n\nText.\n`;

const STATE = `const host=document.getElementById('proof-host')?.firstElementChild;
  const r=host?.shadowRoot;const q=n=>r?.querySelector('[data-testid='+n+']');
  const img=q('drop-diagram-preview')?.querySelector('img');
  const box=host?.getBoundingClientRect();
  return {tag:host?.tagName??'',ran:window.dropRan??'',
    position:text(q('drop-changes-position')),
    lines:[...(r?.querySelectorAll('.line')??[])].map(e=>e.dataset.kind+':'+e.querySelector('.text').textContent),
    live:r?.querySelectorAll('script,iframe,h1,footer,.lines img').length??0,
    nextOff:Boolean(q('drop-changes-next')?.disabled),
    source:q('drop-diagram-source')?.value??'',readonly:Boolean(q('drop-diagram-source')?.readOnly),
    preview:q('drop-diagram-preview')?.dataset.state??'',
    image:img?.complete&&img.naturalWidth>0?img.src:'',outdated:Boolean(img&&'outdated' in img.dataset),
    svg:r?.querySelectorAll('svg').length??0,
    syntax:text(q('drop-diagram-syntax-error')),stale:Boolean(q('drop-diagram-stale')),
    sendOff:Boolean(q('drop-diagram-send')?.disabled),notice:text(q('drop-diagram-notice')),
    target:q('drop-diagram-target')?.selectedOptions[0]?.textContent.trim()??'',
    offscreen:[...(r?.querySelectorAll('button,select,textarea')??[])].filter(e=>shown(e)
      &&(e.getBoundingClientRect().right>innerWidth+1||e.getBoundingClientRect().right>box.right+1)).map(e=>text(e))};`;

const inHost = (testId) =>
  `document.getElementById('proof-host')?.firstElementChild?.shadowRoot?.querySelector('[data-testid=${testId}]')`;

async function prove({ client, call, create, page: tab, drive }) {
  const push = async (slug, content, contentType) =>
    (
      await call('drop.push', {
        slug,
        label: slug,
        source: 'proof-lead',
        artifact: {
          contentBase64: Buffer.from(content).toString('base64'),
          contentType,
          fileName: contentType === 'text/html' ? `${slug}.html` : `${slug}.md`,
        },
      })
    ).drop;
  const listed = async (slug) =>
    (await call('drop.list', {})).drops.find((drop) => drop.slug === slug);
  const evaluate = (source) => tab.evaluate(source);
  const mount = async (tag, module, slug, { reuse = false } = {}) => {
    const drop = JSON.stringify(await listed(slug));
    await evaluate(`(async()=>{
      await import('/src/components/clipboard/${module}.ts');
      let host=document.getElementById('proof-host');
      if(!host){host=document.createElement('div');host.id='proof-host';
        host.style.cssText='position:fixed;inset:0;z-index:99999;display:flex;background:#0d0d14';
        document.body.append(host);}
      if(!${reuse}) host.replaceChildren(document.createElement('${tag}'));
      host.firstElementChild.drop=${drop};return true;})()`);
  };
  const key = async (name, code, keyCode, modifiers = 0, commands) => {
    const event = { key: name, code, windowsVirtualKeyCode: keyCode, modifiers };
    await tab.session.call('Input.dispatchKeyEvent', { type: 'keyDown', ...event, commands });
    await tab.session.call('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
  };
  const insert = (text) => tab.session.call('Input.insertText', { text });
  /** Replaces the whole source the way a person would: focus, select all, type. */
  const rewrite = async (text) => {
    await drive.click(inHost('drop-diagram-source'));
    await key('a', 'KeyA', 65, 4, ['selectAll']);
    await insert(text);
  };
  const shot = async (name) => {
    await drive.shot(name);
    assert.deepEqual((await drive.state()).offscreen, [], `${name}: controls inside the view`);
  };
  const refused = (params, code) =>
    assert.rejects(call('drop.compare', params), (error) => error.code === code);

  // drop.compare over the wire: A, A, B leaves A against B, and only that pair is answered.
  const first = await push('proof-board', A, 'text/html');
  assert.equal((await push('proof-board', A, 'text/html')).previous, undefined);
  const board = await push('proof-board', B, 'text/html');
  assert.equal(board.previous.sha256, first.artifact.sha256);
  const pair = {
    id: board.id,
    baseSha256: board.previous.sha256,
    headSha256: board.artifact.sha256,
  };
  const compared = await call('drop.compare', pair);
  assert.deepEqual([compared.status, compared.hunks.length], ['compared', 2]);
  await refused({ ...pair, baseSha256: pair.headSha256 }, 'DROP_REVISION_STALE');
  await refused({ ...pair, baseSha256: 'nope' }, 'INVALID_PARAMS');
  log('drop.compare', 'A, A, B compares A with B');

  await resize(tab, 1280, 860, false);
  await open({ page: tab }, '#drops');
  await mount('drop-changes-view', 'drop-changes-view', 'proof-board');
  const one = await drive.reach((s) => s.position === 'Change 1 of 2', 'first change');
  for (const line of [
    'remove:<h1>Board A</h1>',
    'add:<h1>Board B</h1>',
    `remove:<script>window.top.dropRan = 'Board A'</script>`,
    `remove:<img src=x onerror="window.dropRan='Board A'">`,
  ])
    assert.ok(one.lines.includes(line), line);
  await shot('changes-1');
  await drive.click(inHost('drop-changes-next'));
  const two = await drive.reach((s) => s.position === 'Change 2 of 2', 'second change');
  assert.ok(two.lines.includes('remove:<footer>old</footer>') && two.nextOff);
  await shot('changes-2');
  await drive.click(inHost('drop-changes-previous'));
  const back = await drive.reach((s) => s.position === 'Change 1 of 2', 'back to the first');
  assert.deepEqual([back.live, back.ran], [0, ''], 'no old or new markup became live');
  log('changes', 'stepped both ways, all markup shown as text');

  // The drop's author is a live chat, so the proposal goes there without choosing one.
  await until(() => create({ name: 'proof-lead' }), 'author chat', 60_000);
  const v1 = await push('proof-plan', plan('Review'), 'text/markdown');
  await mount('drop-diagram-editor', 'drop-diagram-editor', 'proof-plan');
  const started = await drive.reach((s) => s.preview === 'ready' && s.image, 'first preview');
  assert.equal(started.source, 'flowchart TD\n  A[Start] --> B[Review]');
  assert.ok(started.image.startsWith('data:image/svg+xml') && started.svg === 0);
  assert.equal(started.sendOff, true);

  const good = 'flowchart TD\n  A[Start] --> B[Proof]\n  B --> C[Ship]';
  await rewrite(good);
  const drawn = await drive.reach(
    (s) => s.preview === 'ready' && s.source === good && s.image && s.image !== started.image,
    'live preview',
  );
  assert.ok(decodeURIComponent(drawn.image).includes('Ship'));
  await shot('diagram-edited');

  await insert('\n  C -->');
  const broken = await drive.reach((s) => s.preview === 'error', 'syntax error');
  assert.equal(broken.source, `${good}\n  C -->`);
  assert.deepEqual([broken.image, broken.outdated, broken.sendOff], [drawn.image, true, true]);
  assert.ok(broken.syntax.length > 0);
  await shot('diagram-syntax-error');
  // The broken draft is still there after another drop, or this one again, takes the view.
  await mount('drop-changes-view', 'drop-changes-view', 'proof-board');
  await drive.reach((s) => s.tag === 'DROP-CHANGES-VIEW', 'editor gone');
  await mount('drop-diagram-editor', 'drop-diagram-editor', 'proof-plan');
  await drive.reach((s) => s.preview === 'error' && s.source === broken.source, 'draft kept');
  await drive.click(inHost('drop-diagram-source'));
  await key('z', 'KeyZ', 90, 4);
  await drive.reach((s) => s.preview === 'ready' && s.source === good, 'undone by keyboard');
  log('diagram', 'live preview, syntax error kept the draft, undo');

  const sends = [];
  await tab.session.call('Network.enable');
  tab.session.on('Network.webSocketFrameSent', ({ response }) => {
    if (response.payloadData.includes('native.session.send'))
      sends.push(JSON.parse(response.payloadData).params);
  });
  await drive.reach((s) => s.target.startsWith('proof-lead'), 'the author is the target');
  await drive.click(inHost('drop-diagram-send'));
  await drive.reach((s) => s.notice.startsWith('Proposed to proof-lead'), 'proposal sent');
  assert.equal(sends.length, 1);
  for (const part of [v1.artifact.sha256, '`mermaid-1`', '+  B --> C[Ship]'])
    assert.ok(sends[0].text.includes(part), part);
  assert.equal((await listed('proof-plan')).artifact.sha256, v1.artifact.sha256, 'not published');
  await shot('diagram-proposed');

  // The gateway has a newer revision this view has not been handed yet: refused at send time.
  await push('proof-plan', plan('Changed elsewhere'), 'text/markdown');
  await drive.click(inHost('drop-diagram-send'));
  const stale = await drive.reach((s) => s.stale, 'stale at send');
  assert.deepEqual([stale.source, stale.readonly, stale.sendOff], [good, true, true]);
  assert.equal(sends.length, 1, 'the stale edit never left the page');
  await mount('drop-diagram-editor', 'drop-diagram-editor', 'proof-plan', { reuse: true });
  await drive.reach((s) => s.stale && s.source === good, 'still stale with the new drop');
  await resize(tab, 375, 812, true);
  await shot('diagram-stale-375');
  await drive.click(inHost('drop-diagram-discard'));
  await drive.reach(
    (s) => !s.stale && s.source.includes('Changed elsewhere') && s.preview === 'ready',
    'current revision after discard',
  );
  await mount('drop-changes-view', 'drop-changes-view', 'proof-board');
  await drive.reach((s) => s.position === 'Change 1 of 2', 'changes at 375');
  await shot('changes-375');
  assert.equal(await evaluate('window.dropRan ?? ""'), '');
  log('stale', 'refused at send, kept to copy, discard starts from the current revision');
  return { sends, connected: Boolean(client) };
}

await runProof('apps/command-center/scripts/sessions-workbench-proof-fixture.mts', STATE, prove);
