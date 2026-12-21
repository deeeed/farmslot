// Asking about a diagram, end to end on the built bundle: a private gateway, a local native chat on
// the fixture runner, and real pointer and key input in Inspect mode. Clicks on nodes and arrows of
// inline SVGs become targets by id, by a small labelled group, or by position; each note says
// whether it is a question, a change or something to expand, and the session that made the drop
// gets that with the target and the exact revision.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-drop-intents.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots. DROP_PROOF_HTML adds a drop whose every #node-* and
// #edge-* must be picked as itself.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { input, watchSends } from './lib/drop-proof-input.mjs';
import { reviewFrame, STATE } from './lib/drop-review-proof.mjs';
import { log, open, resize, runProof, until } from './lib/sessions-proof-stack.mjs';

const EXTRA = process.env.DROP_PROOF_HTML;

const DIAGRAM = `<!doctype html><html><head><meta name="viewport" content="width=device-width">
<style>body{margin:0;font:16px/1.4 system-ui}svg{display:block;width:420px;height:560px}</style></head><body>
<section id="flow"><svg viewBox="0 0 420 560" role="group" aria-labelledby="flow-title"><title id="flow-title">Delivery</title>
<defs><marker id="tip" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 1L10 5L0 9z"/></marker></defs>
<g id="diagram">
<rect width="420" height="560" fill="#f6f6f6"/>
<g id="node-client" role="button" aria-label="Client node"><title id="client-title">Client</title><rect x="20" y="10" width="380" height="70" fill="#fff" stroke="#999"/><text x="40" y="50">Client draft</text></g>
<g id="edge-client-gateway" role="button"><path d="M210 80L210 150" stroke="#36c" stroke-width="2" marker-end="url(#tip)"/><text x="230" y="120">Send</text></g>
<g id="node-gateway"><g><rect x="20" y="160" width="380" height="70" fill="#fff" stroke="#999"/></g><g><text x="40" y="200">Gateway <tspan>router</tspan></text></g></g>
<line id="edge-gateway-session" aria-label="Queue delivery" x1="210" y1="230" x2="210" y2="300" stroke="#36c" stroke-width="2" marker-end="url(#tip)"/>
<g><rect x="20" y="310" width="380" height="70" fill="#fff" stroke="#999"/><text x="40" y="350">Session</text></g>
<text x="40" y="430">Loose label</text>
<path d="M404 20L404 70" stroke="#c33" stroke-width="2"/>
<circle cx="210" cy="500" r="30" fill="#ddd"/>
</g></svg>
<svg viewBox="0 0 420 60" style="height:60px"><g id="node-wide"><rect width="420" height="60" fill="#eef"/></g><rect id="node-beside" x="200" y="20" width="20" height="20"/></svg></section></body></html>`;

/** What a click at a spot of an element is about, as the composer names it. */
const PICKS = [
  ['#node-client rect', 0.9, /g#node-client .*“Client draft”/],
  ['#node-client text', 0.5, /g#node-client /],
  ['#edge-client-gateway text', 0.5, /g#edge-client-gateway .*“Send”/],
  ['#node-gateway tspan', 0.5, /g#node-gateway .*“Gateway router”/],
  ['#edge-gateway-session', 0, /line#edge-gateway-session .*“Queue delivery”/],
  ['#diagram > g:not([id]) rect', 0.9, /· g in #diagram .*“Session”/],
  ['#diagram > text', 0.5, /· text in #diagram .*“Loose label”/],
  // Beside a node with an id: what is under the pointer wins.
  ['#diagram > path', 0, /· path in #diagram /],
  // A node that fills its drawing is no backdrop: four pixels from another one, it still wins.
  ['#node-wide rect', 196 / 420, /g#node-wide /],
  ['circle', 0.5, /· circle in #diagram /],
];

async function inspect(ctx, slug, body) {
  const { page, drive, push } = ctx;
  const drop = await push(slug, body);
  await open({ page }, `#drops?drop=${drop.id}`);
  await drive.click("id('dn-annotate')");
  await drive.click("id('dn-shape-inspect')");
  await drive.reach((s) => s.review, 'static copy');
  const frame = await reviewFrame(drive);
  await until(() => frame.read(`document.readyState==='complete'`), 'static copy loaded');
  return { drop, frame };
}

/** Picks a spot, chooses an intent, and saves the note. */
async function ask({ drive, keys }, point, { intent, target, text, count }) {
  await keys.tap(point);
  await drive.reach((s) => target.test(s.composer), `picked ${target}`);
  if (intent) await drive.click(`id('dn-intent-${intent}')`);
  await drive.click("id('dn-composer')");
  await keys.type(text);
  await keys.key('Enter', 'Enter', 13, 2);
  await drive.reach((s) => s.notes.length === count, `${count} notes`);
}

async function diagram(ctx, author) {
  const { page, drive, keys, sends } = ctx;
  const { drop, frame } = await inspect(ctx, 'intent-diagram', DIAGRAM);
  for (const [selector, fx, expected] of PICKS) {
    await keys.tap(await frame.point(selector, fx));
    const { composer } = await drive.reach((s) => expected.test(s.composer), `picked ${expected}`);
    assert.doesNotMatch(composer, /flow-title|client-title/);
  }
  // A two-pixel arrow is meant from a few pixels away, over the diagram's background too.
  const arrow = await frame.point('#edge-gateway-session', 0);
  await keys.tap({ x: arrow.x + 7, y: arrow.y });
  await drive.reach((s) => /line#edge-gateway-session/.test(s.composer), 'arrow within reach');
  const outlined = await frame.read(
    `[...document.documentElement.children].slice(2).some(e=>e.getBoundingClientRect().width>=8)`,
  );
  assert.ok(outlined, 'a straight arrow has an outline to see');

  // The first note asks for a change unless told otherwise; the choice carries to the next one.
  assert.equal((await drive.state()).intent, 'Change');
  await drive.click("id('dn-composer')");
  await keys.type('What if this');
  await drive.click("id('dn-intent-ask')");
  await drive.reach((s) => s.intent === 'Ask', 'ask chosen');
  await drive.click("id('dn-composer')");
  await keys.type(' drops?');
  await drive.shot('intent-composer');
  await keys.key('Enter', 'Enter', 13, 2);
  const first = await drive.reach((s) => s.notes.length === 1, 'first note');
  assert.match(first.notes[0], /Ask · line#edge-gateway-session .*What if this drops\?/);
  await keys.tap(await frame.point('#node-client text', 0.5));
  await drive.reach((s) => /node-client/.test(s.composer) && s.intent === 'Ask', 'ask again');
  await drive.click("id('dn-cancel')");
  await ask(ctx, await frame.point('#node-gateway tspan', 0.5), {
    intent: 'explore',
    target: /g#node-gateway/,
    text: 'Failure modes',
    count: 2,
  });
  await ask(ctx, await frame.point('#diagram > text', 0.5), {
    intent: 'ask',
    target: /text in #diagram/,
    text: 'Rename it',
    count: 3,
  });
  // An intent can be changed afterwards.
  await drive.click("ids('dn-note-edit')[2]");
  await drive.click("id('dn-intent-change')");
  await drive.click("id('dn-save')");
  await drive.reach((s) => /Change · text in #diagram/.test(s.notes[2]), 'intent changed');
  // Another tab turns the change into a question while its text is edited here.
  await drive.click("ids('dn-note-edit')[2]");
  await drive.reach((s) => s.intent === 'Change', 'editing the change');
  await editElsewhere(page, `(notes)=>{notes[2].intent='ask'}`);
  await drive.reach((s) => s.intent === 'Ask', 'the editor follows the other tab');
  await drive.click("id('dn-save')");
  await drive.reach((s) => /Ask · text in #diagram/.test(s.notes[2]), 'its question is kept');
  await drive.click("ids('dn-note-edit')[2]");
  await drive.click("id('dn-intent-change')");
  await drive.click("id('dn-save')");
  await drive.reach((s) => /Change · text in #diagram/.test(s.notes[2]), 'changed again');
  await drive.shot('intent-notes');

  await drive.reach((s) => s.target.startsWith('drop-author'), 'goes to the author');
  await drive.click("id('dn-send')");
  await drive.reach((s) => s.notes.length === 0 && !s.error, 'sent');
  assert.equal(sends.length, 1);
  assert.equal(sends[0].sessionId, author.id);
  const { text } = sends[0];
  const viewport = /viewport (\d+) px/.exec(text)[1];
  assert.equal(
    text.slice(text.indexOf('\n') + 1),
    [
      `Drop revision (SHA-256): \`${drop.artifact.sha256}\``,
      '',
      '- **Ask**: answer in this chat and leave the drop unchanged.',
      '- **Change**: revise the drop and republish it to the same slug, `/intent-diagram`.',
      '- **Explore**: expand the selected detail, on the same slug or in a linked companion drop.',
      '',
      `1. **Ask** · \`line#edge-gateway-session (viewport ${viewport} px)\``,
      '   > `Queue delivery`',
      '   What if this drops?',
      `2. **Explore** · \`g#node-gateway (viewport ${viewport} px)\``,
      '   > `Gateway router`',
      '   Failure modes',
      `3. **Change** · \`text in #diagram (viewport ${viewport} px)\``,
      `   Selector: \`${await selectorOf(frame, '#diagram > text')}\``,
      '   > `Loose label`',
      '   Rename it',
    ].join('\n'),
  );
  frame.close();
  return text;
}

/** Another document of this origin changes the saved notes; this page hears it as from any tab. */
async function editElsewhere(page, change) {
  await page.evaluate(`(()=>{const other=document.createElement('iframe');document.body.append(other);
    const storage=other.contentWindow.localStorage;
    const key=Object.keys(storage).find(name=>name.startsWith('farmslot.drop-notes.v1:'));
    const notes=JSON.parse(storage.getItem(key));(${change})(notes);
    storage.setItem(key,JSON.stringify(notes));setTimeout(()=>other.remove(),500);})()`);
}

/** The selector the message must give, checked to find the element. */
async function selectorOf(frame, selector) {
  const path =
    await frame.read(`(()=>{let at=document.querySelector(${JSON.stringify(selector)});const path=[];
    for(;at.parentElement;at=at.parentElement)path.unshift(':nth-child('+([...at.parentElement.children].indexOf(at)+1)+')');
    return [':root',...path].join(' > ')})()`);
  assert.equal(
    await frame.read(
      `document.querySelector(${JSON.stringify(path)})===document.querySelector(${JSON.stringify(selector)})`,
    ),
    true,
  );
  return path;
}

/** Every node and arrow of a real drop is picked as itself, from its middle. */
async function everyPart(ctx, body) {
  const { frame } = await inspect(ctx, 'intent-example', body);
  const ids = await frame.read(
    `[...document.querySelectorAll('svg [id^=node-],svg [id^=edge-]')].map(e=>e.id)`,
  );
  assert.ok(ids.length > 0);
  for (const id of ids) {
    await ctx.keys.tap(await frame.point(`#${id}`, 0.5));
    await ctx.drive.reach((s) => s.composer.includes(`#${id} (`), `picked ${id}`);
  }
  await ctx.drive.shot('intent-example');
  frame.close();
  return ids;
}

async function prove({ page, drive, call, create }) {
  const { session: author } = await until(
    () => create({ name: 'drop-author' }),
    'author chat',
    60_000,
  );
  const push = async (slug, body) =>
    (
      await call('drop.push', {
        kind: 'artifact',
        label: slug,
        slug,
        source: 'drop-author',
        artifact: {
          contentType: 'text/html',
          contentBase64: Buffer.from(body).toString('base64'),
        },
      })
    ).drop;
  await resize(page, 1280, 1400, false);
  const ctx = { page, drive, push, keys: input(page), sends: await watchSends(page) };
  const text = await diagram(ctx, author);
  const parts = EXTRA ? await everyPart(ctx, await readFile(EXTRA, 'utf8')) : [];
  log('message', text);
  if (EXTRA) log('parts of the example', parts.join(', '));
  return { text, parts };
}

await runProof('apps/command-center/scripts/sessions-workbench-proof-fixture.mts', STATE, prove, {
  built: true,
});
