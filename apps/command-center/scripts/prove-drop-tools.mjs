// Changes and Edit diagram over a previewed drop, end to end on the built bundle: a private gateway,
// local native chats on the fixture runner, and real pointer and key input. On the Drops page and
// beside Chat: a plain drop offers neither; a revised drop with a diagram offers both, steps through
// its changes, and sends one edit to the session chosen for its notes. The live preview and the
// notes under a tool stay mounted, Escape uncovers them, and a republish leaves an open edit stale.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-drop-tools.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';

import { input, pointIn, watchSends } from './lib/drop-proof-input.mjs';
import { log, open, resize, runProof, until } from './lib/sessions-proof-stack.mjs';

const STATE = `const host=all.find(e=>(e.tagName==='CLIPBOARD-PANEL'||e.tagName==='WORKSPACE-DROP-PREVIEW')&&shown(e));
  const r=host?.shadowRoot;const q=s=>r?.querySelector(s);const at=n=>all.find(e=>e.dataset?.testid===n);
  const live=q('iframe.frame:not([data-review])');const img=at('drop-diagram-preview')?.querySelector('img');
  return {host:host?.tagName??'',tools:[...(r?.querySelectorAll('[data-testid^=drop-tool-]')??[])].map(e=>text(e)),
    pressed:text(q('[data-testid^=drop-tool-][aria-pressed=true]')),focused:r?.activeElement?.dataset.testid??'',
    open:q('[data-testid=drop-tool]')?.firstElementChild?.tagName??'',annotate:Boolean(q('[data-testid=dn-annotate]')),
    live:Boolean(live),kept:Boolean(live?.proofKept),liveShown:Boolean(live)&&getComputedStyle(live).visibility==='visible',
    body:text(q('.md-doc-rendered')),
    notes:[...(r?.querySelectorAll('[data-testid=dn-note]')??[])].map(e=>text(e)),
    noteTarget:q('[data-testid=dn-target]')?.selectedOptions[0]?.textContent.trim()??'',
    position:text(at('drop-changes-position')),lines:[...all.filter(e=>e.classList?.contains('line')&&e.dataset.kind)].map(e=>e.dataset.kind+':'+e.querySelector('.text').textContent),
    source:at('drop-diagram-source')?.value??'',preview:at('drop-diagram-preview')?.dataset.state??'',
    drawn:Boolean(img?.complete&&img.naturalWidth),stale:Boolean(at('drop-diagram-stale')),
    target:at('drop-diagram-target')?.selectedOptions[0]?.textContent.trim()??'',notice:text(at('drop-diagram-notice')),
    sendOff:Boolean(at('drop-diagram-send')?.disabled),
    sendCovered:[4,-4].map(d=>{const e=at('drop-diagram-send');if(!e)return '';const b=e.getBoundingClientRect();
      return hit(d>0?b.left+d:b.right+d,b.top+b.height/2,e);}).filter(Boolean),
    offscreen:all.filter(e=>shown(e)&&(e.matches('.preview-bar .btn')||['DROP-CHANGES-VIEW','DROP-DIAGRAM-EDITOR'].includes(e.getRootNode().host?.tagName)&&e.matches('button,select,textarea'))
      &&e.getBoundingClientRect().right>innerWidth+1).map(e=>text(e))};`;

const filler = Array.from({ length: 30 }, (_, index) => `<p>Line ${index}</p>`).join('\n');
const board = (title, edge = 'Review') => `<!doctype html>
<h1>${title}</h1>
<pre class="mermaid">flowchart TD
  A[Start] --&gt; B[${edge}]</pre>
${filler}
<footer>${title} ends</footer>`;
const EDIT = 'flowchart TD\n  A[Start] --> B[Proof]\n  B --> C[Ship]';

async function surface(ctx, name, { route, author, chosen }) {
  const { page, drive, keys, push, sends } = ctx;
  const at = `${name}:`;

  const plain = await push(`tools-plain-${name}`, '<!doctype html><p>mermaid is only a word</p>');
  await open({ page }, route(plain.id));
  const quiet = await drive.reach((s) => s.live && s.annotate, `${at} plain drop`);
  assert.deepEqual([quiet.tools, quiet.open], [[], ''], `${at} no clutter on a plain drop`);

  const slug = `tools-board-${name}`;
  await push(slug, board('Board A'), { source: author.name });
  const drop = await push(slug, board('Board B'), { source: author.name });
  await open({ page }, route(drop.id));
  await drive.reach((s) => s.tools.length === 2 && s.live, `${at} both tools`);
  await drive.read(
    `all.find(e=>e.matches('iframe.frame:not([data-review])')&&shown(e)).proofKept=true;return true;`,
  );

  // A note, addressed to a session other than the one proposed first.
  await drive.click("id('dn-annotate')");
  await keys.tap(await pointIn(drive, `r.querySelector('[data-testid=dn-layer]')`, 0.5, 0.3));
  await drive.click("id('dn-composer')");
  await keys.type('Check this');
  await keys.key('Enter', 'Enter', 13, 2);
  const noted = await drive.reach((s) => s.notes.length === 1 && s.noteTarget, `${at} note saved`);
  assert.ok(noted.noteTarget.startsWith(author.name), 'the author first');
  await drive.click("id('dn-annotate')");

  await drive.click("id('drop-tool-changes')");
  const first = await drive.reach((s) => s.position === 'Change 1 of 2', `${at} first change`);
  assert.deepEqual(
    [first.open, first.pressed, first.annotate, first.kept, first.liveShown],
    ['DROP-CHANGES-VIEW', 'Changes', false, true, false],
  );
  assert.ok(first.lines.includes('remove:<h1>Board A</h1>'));
  assert.ok(first.lines.includes('add:<h1>Board B</h1>'));
  await drive.shot(`${name}-1-changes`);
  await drive.click("id('drop-changes-next')");
  await drive.reach((s) => s.position === 'Change 2 of 2', `${at} second change`);
  await keys.key('Escape', 'Escape', 27);
  const uncovered = await drive.reach((s) => !s.open && s.liveShown, `${at} Escape uncovers`);
  assert.deepEqual(
    [uncovered.kept, uncovered.notes.length, uncovered.focused, uncovered.annotate],
    [true, 1, 'drop-tool-changes', true],
    `${at} the same preview and note`,
  );

  await drive.click("id('drop-tool-diagram')");
  const drawn = await drive.reach((s) => s.preview === 'ready' && s.drawn, `${at} diagram`);
  assert.equal(drawn.source, 'flowchart TD\n  A[Start] --> B[Review]');
  assert.ok(drawn.target.startsWith(author.name), `${at} the author first`);
  // The session chosen for the notes is the one the edit goes to.
  await drive.click("id('drop-tool-diagram')");
  await drive.reach((s) => !s.open && s.notes.length === 1, `${at} its button closes it`);
  // A closed select takes the option whose name is typed.
  await drive.read(`id('dn-target').focus();return true;`);
  for (const letter of chosen.name.slice(0, 3))
    await page.session.call('Input.dispatchKeyEvent', { type: 'char', text: letter });
  await drive.reach((s) => s.noteTarget.startsWith(chosen.name), `${at} session chosen for notes`);
  await drive.click("id('drop-tool-diagram')");
  await drive.reach((s) => s.target.startsWith(chosen.name), `${at} the chosen session`);
  await drive.click("id('drop-diagram-source')");
  await keys.key('a', 'KeyA', 65, 4, ['selectAll']);
  await keys.type(EDIT);
  await drive.reach((s) => s.source === EDIT && s.preview === 'ready' && !s.sendOff, `${at} edit`);
  await drive.shot(`${name}-2-diagram`);
  assert.deepEqual((await drive.state()).sendCovered, [], `${at} nothing covers Propose edit`);
  const before = sends.length;
  await drive.click("id('drop-diagram-send')");
  await drive.reach((s) => s.notice.startsWith(`Proposed to ${chosen.name}`), `${at} proposed`);
  assert.equal(sends.length, before + 1);
  assert.equal(sends.at(-1).sessionId, chosen.id);
  for (const part of [drop.artifact.sha256, '`mermaid-1`', 'C[Ship]'])
    assert.ok(sends.at(-1).text.includes(part), part);

  // A republish keeps the open edit, stale; without diagrams it keeps the editor for its draft.
  await push(slug, '<!doctype html><p>No diagram left</p>', { source: author.name });
  const stale = await drive.reach((s) => s.stale, `${at} stale`);
  assert.deepEqual([stale.open, stale.source], ['DROP-DIAGRAM-EDITOR', EDIT]);
  await drive.click("id('drop-diagram-discard')");
  const gone = await drive.reach((s) => !s.open && s.live, `${at} discard ends the editor`);
  assert.deepEqual(gone.tools, ['Changes'], `${at} no diagram, no editor`);
  await drive.reach((s) => s.focused === 'drop-tool-changes', `${at} focus stays in the preview`);

  // Without a draft, an open editor goes with the last diagram.
  await push(slug, board('Board C'), { source: author.name });
  await drive.click("id('drop-tool-diagram')");
  await drive.reach((s) => s.preview === 'ready' && s.drawn, `${at} diagram again`);
  await push(slug, '<!doctype html><p>None again</p>', { source: author.name });
  await drive.reach((s) => !s.open && s.tools.length === 1, `${at} nothing left to edit`);

  const notes = await push(
    `tools-notes-${name}`,
    '# Plan\n\n```mermaid\nflowchart TD\n  A --> B\n```\n',
    { contentType: 'text/markdown' },
  );
  await open({ page }, route(notes.id));
  const markdown = await drive.reach((s) => s.tools.length > 0, `${at} Markdown`);
  assert.deepEqual(markdown.tools, ['Edit diagram']);
  await drive.click("id('drop-tool-diagram')");
  await drive.reach((s) => s.preview === 'ready' && s.drawn, `${at} Markdown diagram`);

  // The same bytes republished as another type are read again, and the editor opens on them.
  const same = `# Plan\n\n\`\`\`mermaid\nflowchart TD\n  A --> B\n\`\`\`\n<!-- ${name} -->\n`;
  const asPage = await push(`tools-same-${name}`, same);
  await open({ page }, route(asPage.id));
  await drive.reach((s) => s.live && s.annotate && !s.tools.length, `${at} a page, no diagram`);
  const asText = await push(`tools-same-${name}`, same, { contentType: 'text/markdown' });
  assert.equal(asText.artifact.sha256, asPage.artifact.sha256);
  await drive.reach((s) => s.tools.includes('Edit diagram'), `${at} the same bytes as Markdown`);
  await drive.click("id('drop-tool-diagram')");
  await drive.reach((s) => s.preview === 'ready' && s.drawn, `${at} its diagram`);

  // An image in the diagram's place ends an editor without a draft.
  const pixel =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  await push(`tools-same-${name}`, Buffer.from(pixel, 'base64'), { contentType: 'image/png' });
  await drive.reach((s) => !s.open && !s.tools.includes('Edit diagram'), `${at} an image`);

  await resize(page, 375, 812, true);
  await open({ page }, route(drop.id));
  await drive.click("id('drop-tool-changes')");
  await drive.reach((s) => s.position, `${at} phone changes`);
  await drive.shot(`${name}-3-phone-changes`);
  assert.deepEqual((await drive.state()).offscreen, [], `${at} phone changes fit`);
  await open({ page }, route(notes.id));
  await drive.click("id('drop-tool-diagram')");
  await drive.reach((s) => s.preview === 'ready' && s.drawn, `${at} phone diagram`);
  await drive.shot(`${name}-4-phone-diagram`);
  const phone = await drive.state();
  assert.deepEqual([phone.offscreen, phone.sendCovered], [[], []], `${at} phone diagram fits`);
  await resize(page, 1280, 1000, false);
  log(`${name} PASS`, first.host);
  return { host: first.host, sent: sends.at(-1) };
}

async function prove({ page, drive, call, create }) {
  const chat = async (name) => {
    const { session } = await until(() => create({ name }), name, 60_000);
    return { id: session.id, name };
  };
  const author = await chat('drop-author');
  const beside = await chat('chat-beside');
  const other = await chat('other-chat');
  const push = async (slug, body, { source, contentType = 'text/html' } = {}) =>
    (
      await call('drop.push', {
        kind: 'artifact',
        label: slug,
        slug,
        ...(source && { source }),
        artifact: { contentType, contentBase64: Buffer.from(body).toString('base64') },
      })
    ).drop;
  await resize(page, 1280, 1000, false);
  const ctx = { page, drive, push, keys: input(page), sends: await watchSends(page) };
  const drops = await surface(ctx, 'drops', {
    route: (id) => `#drops?drop=${id}`,
    author,
    chosen: other,
  });
  assert.equal(drops.host, 'CLIPBOARD-PANEL');
  const besideChat = await surface(ctx, 'chat', {
    route: (id) => `#native?sessionId=${beside.id}&executionNodeId=local&nativeDrop=${id}`,
    author,
    chosen: beside,
  });
  assert.equal(besideChat.host, 'WORKSPACE-DROP-PREVIEW');
  return { drops, chat: besideChat };
}

await runProof('apps/command-center/scripts/sessions-workbench-proof-fixture.mts', STATE, prove, {
  built: true,
});
