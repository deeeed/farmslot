// Running subagents of a chat in Sessions and Pinned Workspaces, end to end on the built bundle: a
// private gateway and native host, a fixture Codex that spawns three collab agents, and one page
// that is never reloaded while they start and settle. Proves the pill in Tree, Flat, Repo and PR,
// the unfolded list with its clock, a click through to that subagent from both lists, contrast and
// overflow at 1440 and 390, and that a chat without subagents shows nothing.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-live-subagents.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results. PROOF_BEFORE=1 only captures the same
// screens, for a bundle built before this feature.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { fixture, log, open, resize, runProof, until } from './lib/sessions-proof-stack.mjs';

const before = process.env.PROOF_BEFORE === '1';
const CHILDREN = ['Audit the gateway', 'Map every caller of the session list', 'Write the tests'];

// The fixture runner answers `fan out` with three spawned collab agents, and settles each one when
// its file appears.
const runner = path.join(fixture.cwd, 'codex');
const source = readFileSync(runner, 'utf8');
const anchor = "  if(text==='approval')";
assert.ok(source.includes(anchor), 'the fixture runner still has its turn handler');
writeFileSync(
  runner,
  source.replace(
    anchor,
    `  if(text==='fan out') {
   for(const [i,prompt] of ${JSON.stringify(CHILDREN)}.entries()) {
    const child='child-'+i;
    send({method:'item/completed',params:{threadId:thread,item:{id:'spawn-'+i,type:'collabAgentToolCall',tool:'spawnAgent',status:'completed',prompt,receiverThreadIds:[child]}}});
    const wait=setInterval(()=>{if(!fs.existsSync('settle-'+i))return;clearInterval(wait);
     send({method:'turn/completed',params:{threadId:child,turn:{id:'t',status:'completed'}}});},20);
   }
   return;
  }
${anchor}`,
  ),
);
const settle = (index) => writeFileSync(path.join(fixture.cwd, `settle-${index}`), '');

const STATE = `
  const rgba=c=>{const n=(c.match(/[\\d.]+/g)??[0,0,0,0]).map(Number);
    const k=c.startsWith('color(')?255:1;return [n[0]*k,n[1]*k,n[2]*k,n[3]??1];};
  const over=(t,b)=>[0,1,2].map(i=>t[i]*t[3]+b[i]*(1-t[3])).concat(1);
  const up=e=>e.assignedSlot??e.parentElement??e.getRootNode().host;
  const behind=e=>{const layers=[];for(let n=e;n;n=up(n))layers.push(rgba(getComputedStyle(n).backgroundColor));
    return layers.reverse().reduce((b,l)=>over(l,b),[10,10,15,1]);};
  const opacity=e=>{let o=1;for(let n=e;n;n=up(n))o*=Number(getComputedStyle(n).opacity);return o;};
  const lum=c=>{const [r,g,b]=c.map(v=>{v/=255;return v<=0.03928?v/12.92:((v+0.055)/1.055)**2.4;});
    return 0.2126*r+0.7152*g+0.0722*b;};
  const ratio=(a,b)=>{const [x,y]=[lum(a),lum(b)].sort((p,q)=>q-p);return (x+0.05)/(y+0.05);};
  const paint=(e,c,b)=>{const f=rgba(c);f[3]*=opacity(e);return ratio(over(f,b),b);};
  const live=all.filter(e=>e.tagName==='LIVE-SUBAGENTS'&&shown(e)).map(e=>{
    const q=n=>[...e.shadowRoot.querySelectorAll('[data-testid='+n+']')];
    const pill=q('live-subagents-pill')[0],rows=q('live-subagent');
    const box=e.getBoundingClientRect();
    const words=[...e.shadowRoot.querySelectorAll('button,.label,.elapsed,.more')];
    return {surface:e.surface,pill:text(pill),open:pill.ariaExpanded==='true',
      labels:rows.map(r=>text(r.querySelector('.label'))),elapsed:rows.map(r=>text(r.querySelector('.elapsed'))),
      text:Math.min(...words.map(w=>paint(w,getComputedStyle(w).color,behind(w)))),
      border:paint(pill,getComputedStyle(pill).borderTopColor,behind(up(pill))),
      inside:box.left>=0&&box.right<=innerWidth+1&&words.every(w=>w.getBoundingClientRect().right<=box.right+1)};});
  const view=all.find(e=>e.tagName==='NATIVE-SUBAGENT-TIMELINE'&&shown(e));
  const nav=all.find(e=>e.matches?.('farm-app > nav'));
  return {live,mode:all.find(e=>e.dataset?.dirView)?.dataset.dirView,
    cards:ids('session-card-name').map(text),viewing:view?.subagentId??'',
    sidebar:all.find(e=>e.matches?.('.fa-nav-toggle'))?.title==='Collapse sidebar'&&(nav?.getBoundingClientRect().width??0)>=200};`;

const element = (surface) =>
  `all.find(e=>e.tagName==='LIVE-SUBAGENTS'&&e.surface==='${surface}'&&shown(e))?.shadowRoot`;
const pill = (surface) => `${element(surface)}?.querySelector('[data-testid=live-subagents-pill]')`;
const row = (surface, index) =>
  `${element(surface)}?.querySelectorAll('[data-testid=live-subagent]')[${index}]`;
const on = (state, surface) => state.live.filter((item) => item.surface === surface);

const SIDEBAR = "all.find(e=>e.matches?.('.fa-nav-toggle')&&shown(e))";

async function prove({ call, create, page, drive }) {
  const measured = [];
  const shot = async (name) => {
    const { live } = await drive.state();
    for (const item of live) {
      assert.ok(item.text >= 4.5, `${name}: text contrast ${item.text}`);
      assert.ok(item.border >= 3, `${name}: border contrast ${item.border}`);
      assert.ok(item.inside, `${name}: fits its row (${JSON.stringify(item)})`);
      measured.push({ name, ...item });
    }
    await drive.shot(name);
  };
  // Refused until the native host is up, which takes a while on a loaded machine.
  const chat = (name) => until(() => create({ name }), name, 90_000);
  const { session: lead } = await chat('Fan-out lead');
  await chat('Quiet chat');
  const pin = `all.find(e=>e.dataset?.nativeSession==='${lead.id}')?.querySelector('workspace-pin')`;

  await resize(page, 1440, 900, false);
  await open({ page }, '#sessions');
  await drive.reach((s) => s.cards.length === 2, 'both chats listed');
  await drive.click(`(${pin}?.shadowRoot??${pin})?.querySelector('button')`);
  const showPins = async () => {
    if (!(await drive.state()).sidebar) await drive.click(SIDEBAR);
    await drive.reach((s) => s.sidebar, 'sidebar open');
  };
  await showPins();
  await page.evaluate('window.__sameDocument=true');
  assert.deepEqual((await drive.state()).live, [], 'no subagents, no extra chrome');

  const sent = Date.now();
  await call('native.session.send', {
    sessionId: lead.id,
    executionNodeId: 'local',
    commandId: crypto.randomUUID(),
    text: 'fan out',
  });
  if (before) {
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    await drive.shot('before-1440');
    await resize(page, 390, 844, true);
    await open({ page }, '#sessions');
    await drive.reach((s) => s.cards.length === 2, 'phone');
    await drive.shot('before-390');
    await showPins();
    await drive.shot('before-390-pinned');
    return {};
  }
  const three = (s) =>
    ['sessions', 'pinned'].every((at) => on(s, at)[0]?.pill.startsWith('3 subagents'));
  const first = await drive.reach(three, 'both lists follow the fan-out');
  const shownAfter = Date.now() - sent;
  assert.equal(first.live.length, 2, 'the quiet chat shows none');
  log('three subagents', `shown ${shownAfter} ms after the send`);
  await shot('1440-folded');

  for (const mode of ['flat', 'project', 'work', 'hierarchy']) {
    await drive.click(`id('sessions-group-${mode}')`);
    await drive.reach((s) => s.mode === mode && on(s, 'sessions').length === 1, mode);
    await drive.click(pill('sessions'));
    const { live } = await drive.reach((s) => on(s, 'sessions')[0]?.labels.length === 3, mode);
    assert.deepEqual(live.find((item) => item.surface === 'sessions').labels, CHILDREN);
    assert.equal(live.find((item) => item.surface === 'pinned').open, false, 'folds are separate');
    await shot(`1440-${mode}`);
    await drive.click(pill('sessions'));
    await drive.reach((s) => !on(s, 'sessions')[0].open, `${mode} folds`);
  }
  await drive.click(pill('sessions'));
  await drive.click(pill('pinned'));
  const started = await drive.reach(
    (s) => s.live.every((item) => item.labels.length === 3),
    'open',
  );
  await drive.reach(
    (s) =>
      s.live.every((item, i) => item.elapsed.every((at, j) => at !== started.live[i].elapsed[j])),
    'the clock runs in both lists',
  );
  await shot('1440-both-open');

  settle(1);
  const two = await drive.reach(
    (s) => s.live.every((i) => i.pill.startsWith('2 subagents')),
    'two',
  );
  assert.deepEqual(two.live[0].labels, [CHILDREN[0], CHILDREN[2]]);
  assert.equal(await page.evaluate('window.__sameDocument'), true, 'never reloaded');
  await shot('1440-one-settled');

  const opened = (child) => (s) => s.hash.startsWith('#native?') && s.viewing.endsWith(child);
  await drive.click(row('sessions', 1));
  await drive.reach(opened('child-2'), 'a Sessions row opens its subagent');
  await shot('1440-opened-from-sessions');
  await drive.click(row('pinned', 0));
  await drive.reach(opened('child-0'), 'a pinned row switches the open chat to its subagent');
  await shot('1440-opened-from-pinned');

  await resize(page, 390, 844, true);
  await open({ page }, '#sessions');
  await drive.reach((s) => on(s, 'sessions').length === 1, 'phone');
  await drive.click(pill('sessions'));
  await drive.reach((s) => on(s, 'sessions')[0].labels.length === 2, 'phone list');
  await shot('390-sessions');
  await showPins();
  await drive.click(pill('pinned'));
  await drive.reach((s) => on(s, 'pinned')[0]?.labels.length === 2, 'phone sidebar list');
  await shot('390-pinned');
  await drive.click(row('pinned', 1));
  await drive.reach(opened('child-2'), 'a pinned row opens its subagent on a phone');

  await resize(page, 1440, 900, false);
  await open({ page }, '#sessions');
  await showPins();
  await drive.reach(
    (s) => ['sessions', 'pinned'].every((at) => on(s, at)[0]?.pill.startsWith('2 subagents')),
    'both pills mounted before final settle',
  );
  await page.evaluate('window.__sameDocument=true');
  settle(0);
  settle(2);
  await drive.reach((s) => s.cards.length === 2 && !s.live.length, 'all settled, pills gone live');
  assert.equal(await page.evaluate('window.__sameDocument'), true, 'final settle never reloaded');
  return { shownAfter, measured };
}
await runProof('apps/command-center/scripts/sessions-workbench-proof-fixture.mts', STATE, prove, {
  built: true,
});
