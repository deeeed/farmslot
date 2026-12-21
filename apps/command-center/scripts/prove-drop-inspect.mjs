// Inspect mode and layout checks on an HTML drop, end to end on the built bundle: a private
// gateway, local native chats on the fixture runner, and real pointer and key input. On the Drops
// page and beside Chat: one mobile button is clipped at 390 px, found by the offscreen check,
// revealed, queued into the notes and sent once; an unfinished check of the next version leaves it
// unverified, and the fixed version resolves it. Also: an element and a text selection become
// notes, a stale note is reattached to its one match, a sibling frame that knows the nonce is
// refused, the copy runs nothing of the author's, and the raw bytes and policy never change.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-drop-inspect.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { CdpSession } from '../../../packages/recipe-runner/src/runtime/cdp.ts';

import { input, watchSends } from './lib/drop-proof-input.mjs';
import { cdpPort, log, open, resize, runProof, ui, until } from './lib/sessions-proof-stack.mjs';

const LIVE_SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox';

/** `clipped` cuts the button off below 600 px. `filler` elements put the page over the node cap. */
const board = ({ clipped, filler = 0, lead = 'Pick a plan' }) => `<!doctype html>
<html><head><meta name="viewport" content="width=device-width">
<style>body{margin:0;font:16px/1.5 system-ui;color:#222}main{padding:16px}
.actions{overflow:hidden;white-space:nowrap;padding:8px 0}
.actions button{width:260px;height:40px;margin-left:${clipped ? '160px' : '0'}}
@media (width >= 600px){.actions button{margin-left:0}}
.cut{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;width:120px}
.scroller{overflow:auto;width:200px;white-space:nowrap}.gone{display:none}</style></head>
<body><main><h1>${lead}</h1><section id="annual"><p>Annual plan costs 120 a year.</p>
<div class="actions"><button id="renew" onclick="document.title='ran'">Renew annual plan</button></div></section>
<p class="cut">An ellipsis hides the rest on purpose</p>
<div class="scroller">A scroller keeps all of this long line within reach of the reader</div>
<p class="gone">Hidden on purpose</p>
<p id="terms">Terms apply to every plan and renewal.</p>
<form action="https://example.com/steal"><input value="typed secret"></form>
<img id="title" alt=""><div id="draft" contenteditable><b>Private draft</b></div>
<a id="away" href="https://example.com/away">Leave</a></main>
<script>document.body.append(Object.assign(document.createElement('p'),{id:'scripted',textContent:'Added by script'}))</script>
${'<i></i>'.repeat(filler)}</body></html>`;

/** Three real problems (the table only below 700 px) among things that look like them on purpose. */
const RULES = `<!doctype html><html><head><style>
body{margin:0;font:16px/1.5 system-ui;color:#222}main{padding:16px}
header{position:sticky;top:0;background:#fff;height:40px}footer{position:fixed;bottom:0;left:0;right:0;background:#eee;height:40px}
.scroller{overflow-x:auto}.scroller p{width:900px}.clamp{display:-webkit-box;-webkit-line-clamp:1;-webkit-box-orient:vertical;overflow:hidden;width:160px}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}.folded{max-height:0;overflow:hidden}.clear{opacity:0}
.menu{position:absolute;left:-300px;top:0;width:280px}.spin{width:20px;height:20px;background:#ccc;animation:s 1s linear infinite}
@keyframes s{to{transform:translateX(40px)}}dialog{top:220px}.hero{position:relative;height:60px}.hero *{position:absolute;inset:0;margin:0}
.glass{position:absolute;inset:0;background:rgba(0,0,0,.1)}
#cut{height:30px;overflow:hidden;width:200px}#row{position:relative;height:40px}#row button{position:absolute;left:20px;top:0;height:30px;background:#336;color:#fff}
</style></head><body><header>Sticky header</header><main>
<table id="wide" style="width:640px"><tr><td>Wide table</td></tr></table>
<p id="cut">This paragraph has far more words than its fixed height can ever show at once</p>
<div id="row"><span id="price">120 per year</span><button>Renew</button></div>
<div class="scroller"><p>Scrolls inside its own box</p></div><p class="clamp">Clamped to one line on purpose, whatever its length</p>
<span class="sr">For screen readers</span><div class="folded"><button>Folded away</button></div><button class="clear">Invisible</button>
<nav class="menu"><a href="#x">Off canvas</a></nav><div class="spin"></div>
<div class="hero"><div style="background:#def"></div><p>Text over a picture</p></div>
<div class="hero"><p>Text under glass</p><div class="glass"></div></div>
<svg width="120" height="40"><rect width="120" height="40" fill="#def"/><text x="10" y="25">In a chart</text></svg>
<details><summary>More</summary><p style="width:2000px">Closed</p></details>
<form><input name="checkVisibility"><img id="matches" alt=""><img name="body" alt=""></form>
<dialog open>A dialog covers the page</dialog><p style="height:1500px">Long page</p><p>End</p></main><footer>Fixed footer</footer></body></html>`;

const STATE = `const host=all.find(e=>(e.tagName==='CLIPBOARD-PANEL'||e.tagName==='WORKSPACE-DROP-PREVIEW')&&shown(e));
  const r=host?.shadowRoot;const q=s=>r?.querySelector(s);const qa=s=>[...(r?.querySelectorAll(s)??[])];
  const review=q('[data-testid=dn-review-frame]');
  return {host:host?.tagName??'',live:q('iframe:not([data-review])')?.getAttribute('sandbox')??'',
    mode:q('[data-testid=dn-layer]')?.dataset.mode??'',
    layerEvents:q('[data-testid=dn-layer]')?getComputedStyle(q('[data-testid=dn-layer]')).pointerEvents:'',
    review:review?{sandbox:review.getAttribute('sandbox'),width:Math.round(review.getBoundingClientRect().width)}:null,
    label:text(q('[data-testid=dn-review-label]')),reviewError:text(q('[data-testid=dn-review-error]')),
    checks:text(q('[data-testid=dn-layout-checks]')),checker:Boolean(q('[data-testid=dn-checker-frame]')),
    findings:qa('[data-testid=dn-finding]').map(e=>({status:e.dataset.status,rule:e.dataset.rule,width:e.dataset.width,
      unverified:'unverified' in e.dataset,text:text(e)})),
    reviewNotice:text(q('[data-testid=dn-review-notice]')),composer:text(q('[data-testid=dn-composer-box]')),notes:qa('[data-testid=dn-note]').map(e=>text(e)),
    reattach:Boolean(q('[data-testid=dn-note-reattach]')),
    notice:text(q('[data-testid=dn-notice]')),error:text(q('[data-testid=dn-error]')),
    target:q('[data-testid=dn-target]')?.selectedOptions[0]?.textContent.trim()??'',
    send:text(q('[data-testid=dn-send]')),
    offscreen:qa('.dn-tray button,.dn-review-bar button,.preview-bar .btn').filter(e=>shown(e)&&e.getBoundingClientRect().right>innerWidth+1).map(e=>text(e))};`;

const CHECKED = /390 px checked · 1440 px checked/;
const clippedAt390 = (s) => s.findings.find((f) => f.rule === 'clipped' && f.width === '390');

/** A session inside the shown static copy, which is a process of its own. */
async function reviewFrame(drive) {
  const src = await drive.read(
    `return ids('dn-review-frame')[0]?.src??all.find(e=>e.dataset?.testid==='dn-review-frame')?.src`,
  );
  const target = await until(async () => {
    const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    return targets.find((entry) => entry.type === 'iframe' && entry.url === src);
  }, 'static copy target');
  const session = await CdpSession.connect(target.webSocketDebuggerUrl);
  const errors = [];
  session.on('Log.entryAdded', ({ entry }) => {
    // The live preview can share this process. Its policy, which must not change here, lists IPv6
    // hosts that Chrome does not support and logs.
    if (entry.level === 'error' && !/\/content\?/.test(entry.url ?? ''))
      errors.push(`${entry.text} ${entry.url ?? ''}`);
  });
  // Also replays what was logged while the copy loaded.
  await session.call('Log.enable');
  const read = async (expression) => {
    const { result, exceptionDetails } = await session.call('Runtime.evaluate', {
      expression,
      returnByValue: true,
    });
    assert.equal(exceptionDetails, undefined, expression);
    return result.value;
  };
  /** Page coordinates of a point in the copy's element, once the tray around it holds still. */
  const point = async (...args) => {
    let last = await measure(...args);
    return until(async () => {
      await delay(200);
      const next = await measure(...args);
      const still = next.x === last.x && next.y === last.y;
      last = next;
      return still && next;
    }, args[0]);
  };
  const measure = async (selector, fx, fy = 0.5) => {
    const at = await read(
      `(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const b=e.getBoundingClientRect();return {x:b.left+b.width*${fx},y:b.top+b.height*${fy}}})()`,
    );
    const frame = await drive.read(
      `const b=id('dn-review-frame').getBoundingClientRect();return {x:b.left,y:b.top};`,
    );
    return { x: Math.round(frame.x + at.x), y: Math.round(frame.y + at.y) };
  };
  const close = () => {
    session.close();
    assert.deepEqual(errors, [], 'no errors inside the static copy');
  };
  return { read, point, src, close };
}

const raw = async (id, token) => {
  const response = await fetch(`${ui}/api/drops/${id}/content`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return {
    sha256: createHash('sha256')
      .update(Buffer.from(await response.arrayBuffer()))
      .digest('hex'),
    csp: response.headers.get('content-security-policy'),
  };
};

/** The copy has the author's page and nothing of the author's that acts. */
async function inertCopy(frame) {
  assert.deepEqual(
    await frame.read(`({origin,title:document.title,scripts:document.scripts.length,
      scripted:!!document.getElementById('scripted'),image:!!document.getElementById('title'),away:document.getElementById('away').getAttribute('href'),
      action:document.forms[0].getAttribute('action'),onclick:document.getElementById('renew').getAttribute('onclick')})`),
    {
      origin: 'null',
      title: '',
      scripts: 0,
      scripted: false,
      image: true,
      away: '#',
      action: null,
      onclick: null,
    },
  );
}

/**
 * A sibling frame that repeats the real load's ready message, nonce included, before the real one
 * arrives, and offers a port that forges a pick. `replay` sends it again after the real one.
 */
async function forgedSibling(page, drive) {
  const pick = {
    v: 1,
    kind: 'target',
    cause: 'pick',
    target: { tag: 'p', path: [1], quote: 'forged', viewport: { width: 1, height: 1 } },
  };
  const script = `onmessage=({data})=>{const c=new MessageChannel();
    c.port1.postMessage(${JSON.stringify(pick)});parent.postMessage(data,'*',[c.port2]);};`;
  await drive.read(`const panel=all.find(e=>e.shadowRoot?.querySelector('[data-testid=dn-layer]'));
    const f=document.createElement('iframe');f.id='forged';f.sandbox='allow-scripts';
    f.srcdoc=${JSON.stringify(`<script>${script}</script>`)};
    f.onload=()=>{window.forgery={order:[],loaded:true};};document.body.append(f);
    new MutationObserver((_,observer)=>{
      const src=panel.shadowRoot.querySelector('iframe[data-review=visible]')?.src;if(!src)return;
      observer.disconnect();
      const [,dropId,sha256,nonce]=JSON.parse(atob(new URL(src).searchParams.get('_fs_drop').split('.')[0]
        .replaceAll('-','+').replaceAll('_','/')));
      addEventListener('message',event=>{if(event.data?.nonce===nonce)
        forgery.order.push(event.source===f.contentWindow?'forged '+event.origin:'real')});
      forgery.ready={type:'farmslot.drop-review.ready',v:1,nonce,dropId,sha256};
      f.contentWindow.postMessage(forgery.ready,'*');
    }).observe(panel.shadowRoot,{subtree:true,childList:true});return true;`);
  await until(() => page.evaluate(`window.forgery?.loaded===true`), 'forging frame ready');
  const heard = (count) =>
    until(async () => {
      const order = await page.evaluate(`forgery.order`);
      return order.length === count && order;
    }, `${count} ready messages`);
  return {
    async refused() {
      assert.deepEqual(await heard(2), ['forged null', 'real'], 'the forged one came first');
      await page.evaluate(
        `document.getElementById('forged').contentWindow.postMessage(forgery.ready,'*')`,
      );
      await heard(3);
      await delay(300);
      const { composer, reviewError } = await drive.state();
      assert.deepEqual([composer, reviewError], ['', ''], 'forgeries refused');
      await page.evaluate(`document.getElementById('forged').remove()`);
    },
  };
}

async function review(ctx, name, { route, target, session }) {
  const { page, drive, keys, sends, push, token } = ctx;
  const slug = `inspect-${name}`;
  const first = await push(slug, board({ clipped: true }));
  const rawBefore = await raw(first.id, token);
  assert.equal(rawBefore.sha256, first.artifact.sha256);
  await open({ page }, route(first.id));
  const quiet = await drive.reach((s) => s.live, `${name} live preview`);
  assert.deepEqual([quiet.live, quiet.checker, quiet.checks], [LIVE_SANDBOX, false, '']);

  // Annotate alone starts the offscreen checks; the live frame and its pins stay as they were.
  await drive.click("id('dn-annotate')");
  const checked = await drive.reach((s) => CHECKED.test(s.checks), `${name} both widths checked`);
  assert.deepEqual([checked.mode, checked.layerEvents, checked.review], ['pin', 'auto', null]);
  assert.deepEqual(
    checked.findings.map(({ status, rule, width }) => [status, rule, width]),
    [['open', 'clipped', '390']],
    'the clipped button only: not the ellipsis, scroller or hidden text',
  );
  assert.match(checked.findings[0].text, /button#renew "Renew annual plan" is cut off by \d+ px/);
  await until(async () => !(await drive.state()).checker, 'the offscreen copy is closed');

  // Inspect: the overlay steps aside, and the labelled copy takes the clicks.
  const sibling = await forgedSibling(page, drive);
  await drive.click("id('dn-shape-inspect')");
  const inspecting = await drive.reach((s) => s.review, 'static copy');
  assert.deepEqual([inspecting.layerEvents, inspecting.live], ['none', LIVE_SANDBOX]);
  assert.equal(inspecting.review.sandbox, 'allow-scripts');
  assert.match(inspecting.label, /^Static copy\. Scripts are off; use Pin for what they add\./);
  const frame = await reviewFrame(drive);
  await until(() => frame.read(`document.readyState==='complete'`), 'static copy loaded');
  await inertCopy(frame);
  await sibling.refused();

  // An element becomes a note; clicking a link in the copy picks it and goes nowhere.
  await keys.tap(await frame.point('#away', 0.5));
  await drive.reach((s) => /New note · a#away.*“Leave”/.test(s.composer), 'link picked');
  await keys.tap(await frame.point('#draft b', 0.5));
  const draft = await drive.reach((s) => /New note · b in #draft/.test(s.composer), 'draft picked');
  assert.doesNotMatch(draft.composer, /Private/, 'what is in an editable box is not quoted');
  await keys.tap(await frame.point('h1', 0.2));
  await drive.reach((s) => /New note · h1 .*“Pick a plan”/.test(s.composer), 'heading picked');
  await drive.click("id('dn-composer')");
  await keys.type('Say what the plans are');
  await keys.key('Enter', 'Enter', 13, 2);
  await drive.reach((s) => s.notes.length === 1, 'element note');

  // So does selected text.
  await keys.drag(await frame.point('#terms', 0.01), await frame.point('#terms', 0.12));
  await drive.reach((s) => /New note · Text in p#terms .*“T?erms/.test(s.composer), 'text picked');
  await drive.click("id('dn-composer')");
  await keys.type('Link the terms');
  await keys.key('Enter', 'Enter', 13, 2);
  await drive.reach((s) => s.notes.length === 2, 'text note');

  // Reveal holds the copy at the finding's width; Queue selected makes an editable note.
  await drive.click("id('dn-finding-reveal')");
  await drive.reach((s) => s.review?.width === 390, 'copy held at 390 px');
  await until(
    () => frame.read(`innerWidth===390&&document.documentElement.lastElementChild!==document.body`),
    'finding outlined',
  );
  assert.equal(await frame.read(`document.querySelector('.actions').scrollLeft`), 0);
  await drive.shot(`${name}-1-revealed`);
  await drive.click("id('dn-finding-select')");
  await drive.click("id('dn-queue-selected')");
  const queued = await drive.reach((s) => s.notes.length === 3, 'queued finding');
  assert.equal(clippedAt390(queued).status, 'queued');
  assert.equal(sends.length, ctx.sent, 'nothing is sent by queueing');
  await drive.click("ids('dn-note-edit')[2]");
  await drive.click("id('dn-composer')");
  await keys.type(' Please fix.');
  await keys.key('Enter', 'Enter', 13, 2);
  await drive.reach((s) => s.notes[2]?.includes('Please fix.'), 'queued note edited');

  // One send, and only its receipt marks the finding sent.
  await drive.reach((s) => s.target.startsWith(target), 'review target');
  await drive.click("id('dn-send')");
  const sent = await drive.reach((s) => s.notes.length === 0 && !s.error, 'sent');
  assert.equal(clippedAt390(sent).status, 'sent');
  ctx.sent += 1;
  assert.equal(sends.length, ctx.sent, 'sent once');
  const params = sends.at(-1);
  assert.equal(params.sessionId, session.id);
  assert.match(params.text, /\n1\. `h1 \(viewport \d+ px\)`\n {3}> `Pick a plan`\n/);
  assert.match(params.text, /\n2\. `Text in p#terms \(viewport \d+ px\)`\n {3}> `T?erms/);
  assert.match(
    params.text,
    /\n3\. `button#renew \(viewport 390 px\)`\n {3}> `Renew annual plan`\n[^\n]*At 390 px, `button#renew "Renew annual plan"` is cut off by \d+ px/,
  );
  assert.doesNotMatch(params.text, /typed secret|_fs_drop/);

  // A note on this version, for the next ones to leave behind.
  await keys.tap(await frame.point('#terms', 0.3));
  await drive.reach((s) => /New note · p#terms/.test(s.composer), 'terms picked');
  await drive.click("id('dn-composer')");
  await keys.type('Shorten');
  await keys.key('Enter', 'Enter', 13, 2);
  await drive.reach((s) => s.notes.length === 1, 'note before the republish');
  frame.close();

  // A check that cannot finish resolves nothing.
  await push(slug, board({ clipped: false, filler: 6100 }));
  const partial = await drive.reach(
    (s) => /390 px not checked: too many elements/.test(s.checks),
    'incomplete check',
  );
  assert.deepEqual(
    [clippedAt390(partial).status, clippedAt390(partial).unverified],
    ['sent', true],
  );

  // The fixed version resolves it, and the older note finds its element again.
  await push(slug, board({ clipped: false, lead: 'Choose a plan' }));
  const fixed = await drive.reach((s) => CHECKED.test(s.checks), 'fixed version checked');
  assert.deepEqual(
    fixed.findings.map(({ status, rule, width }) => [status, rule, width]),
    [['resolved', 'clipped', '390']],
  );
  assert.match(fixed.notes[0], /p#terms .* earlier version/);
  await drive.click("id('dn-note-jump')");
  await drive.click("id('dn-note-reattach')");
  await drive.reach((s) => s.notes[0] && !s.notes[0].includes('earlier version'), 'reattached');
  await drive.shot(`${name}-2-resolved`);
  await drive.click("id('dn-finding-dismiss')");
  await drive.reach((s) => s.findings.length === 0, 'resolved issue cleared');
  assert.deepEqual((await drive.state()).offscreen, [], 'controls inside the viewport');

  const again = await push(slug, board({ clipped: true }));
  assert.deepEqual(await raw(again.id, token), rawBefore, 'raw bytes and policy unchanged');
  assert.equal(sends.length, ctx.sent);
  log(`${name} reviewed`, JSON.stringify({ finding: checked.findings[0], params }));
  return { finding: checked.findings[0], text: params.text, resolved: fixed.findings[0] };
}

/** Every rule finds its problem, at the widths that have it, and nothing that is meant to be so. */
async function layoutRules({ page, drive, push }) {
  const { id } = await push('inspect-rules', RULES);
  await open({ page }, `#drops?drop=${id}`);
  await drive.click("id('dn-annotate')");
  const { findings } = await drive.reach((s) => CHECKED.test(s.checks), 'rules checked');
  assert.deepEqual(
    findings.map(({ rule, width, text }) => [width, rule, /px, (.*?) "/.exec(text)[1]]),
    [
      ['390', 'page-overflow', 'table#wide'],
      ['390', 'clipped', 'p#cut'],
      ['390', 'overlap', 'button in #row'],
      ['1440', 'clipped', 'p#cut'],
      ['1440', 'overlap', 'button in #row'],
    ],
  );
  assert.match(findings[0].text, /runs 266 px past the page/);
  assert.match(findings[2].text, /"Renew" covers \d+ px of span#price "120 per year"/);
  await drive.shot('rules');

  await drive.click("ids('dn-finding-dismiss')[0]");
  await drive.reach((s) => s.findings.length === 4, 'dismissed');
  await drive.click("id('dn-annotate')");
  await open({ page }, `#drops?drop=${id}`);
  await drive.click("id('dn-annotate')");
  await drive.reach((s) => CHECKED.test(s.checks) && s.findings.length === 4, 'still dismissed');
  await push('inspect-rules', RULES.replace('Long page', 'A longer page'));
  await drive.reach(
    (s) => CHECKED.test(s.checks) && s.findings.length === 5,
    'back on a new version',
  );

  // On a phone the copy, its label and the drawer still fit.
  await resize(page, 375, 812, true);
  await open({ page }, `#drops?drop=${id}`);
  await drive.click("id('dn-annotate')");
  await drive.click("id('dn-shape-inspect')");
  await drive.reach((s) => CHECKED.test(s.checks) && s.review, 'phone inspect');
  await drive.shot('phone-inspect');
  assert.deepEqual((await drive.state()).offscreen, [], 'phone controls inside the viewport');
  await resize(page, 1280, 860, false);
  return findings;
}

/** A match past the search limit is no match to act on, and a page nested too deep says so. */
async function limits({ page, drive, keys, push }, logged) {
  const buy = '<button id="buy">Buy</button>';
  const { id } = await push('inspect-limits', `<!doctype html>${buy}`);
  await open({ page }, `#drops?drop=${id}`);
  await drive.click("id('dn-annotate')");
  await drive.click("id('dn-shape-inspect')");
  await drive.reach((s) => s.review, 'static copy');
  const frame = await reviewFrame(drive);
  await until(() => frame.read(`document.readyState==='complete'`), 'static copy loaded');
  await keys.tap(await frame.point('#buy', 0.5));
  await drive.reach((s) => /New note · button#buy/.test(s.composer), 'button picked');
  await drive.click("id('dn-composer')");
  await keys.type('Which one');
  await keys.key('Enter', 'Enter', 13, 2);
  await drive.reach((s) => s.notes.length === 1, 'button note');
  frame.close();
  const twin = buy.replace(' id="buy"', '');
  const page2 = `<!doctype html>${twin}${'<button>x</button>'.repeat(5000)}${twin}`;
  await push('inspect-limits', page2);
  await drive.reach((s) => /earlier version/.test(s.notes[0] ?? ''), 'button note is stale');
  await drive.click("id('dn-note-jump')");
  const seen = await drive.reach((s) => s.reviewNotice, 'reveal answered');
  assert.deepEqual([seen.reviewNotice, seen.reattach], ['No single match in this version.', false]);

  assert.deepEqual(logged.splice(0), []);
  await push('inspect-limits', `<!doctype html>${'<div>'.repeat(600)}`);
  await drive.reach((s) => /static copy did not load/.test(s.reviewError), 'too deep');
  for (const entry of logged.splice(0)) assert.match(entry, /422/, 'only the refused copy');
}

async function prove({ page, drive, call, create, token }) {
  const { session: author } = await until(
    () => create({ name: 'drop-author' }),
    'author chat',
    60_000,
  );
  const { session: beside } = await until(
    () => create({ name: 'chat-beside' }),
    'beside chat',
    60_000,
  );
  const logged = [];
  await page.session.call('Log.enable');
  page.session.on('Log.entryAdded', ({ entry }) => {
    if (entry.level === 'error') logged.push(`${entry.source}: ${entry.text} ${entry.url ?? ''}`);
  });
  const push = async (slug, body) =>
    (
      await call('drop.push', {
        kind: 'artifact',
        label: slug,
        slug,
        ...(slug === 'inspect-drops' && { source: 'drop-author' }),
        artifact: {
          contentType: 'text/html',
          contentBase64: Buffer.from(body).toString('base64'),
        },
      })
    ).drop;
  const ctx = {
    page,
    drive,
    push,
    token,
    keys: input(page),
    sends: await watchSends(page),
    sent: 0,
  };
  await resize(page, 1280, 860, false);
  const rules = await layoutRules(ctx);
  await limits(ctx, logged);
  const drops = await review(ctx, 'drops', {
    route: (id) => `#drops?drop=${id}`,
    target: 'drop-author',
    session: author,
  });
  await resize(page, 1280, 1000, false);
  const chat = await review(ctx, 'chat', {
    route: (id) => `#native?sessionId=${beside.id}&executionNodeId=local&nativeDrop=${id}`,
    target: 'chat-beside',
    session: beside,
  });
  assert.deepEqual(logged, [], 'no logged errors');
  return { rules, drops, chat };
}

await runProof('apps/command-center/scripts/sessions-workbench-proof-fixture.mts', STATE, prove, {
  built: true,
});
