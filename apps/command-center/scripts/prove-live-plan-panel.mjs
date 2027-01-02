// The Live Plan drawer of a Lead chat, end to end on the built bundle: a private gateway, a Lead on
// the fixture runner with real child chats, seeded runs, PR monitors and one plan. Proves the four
// sections fill themselves from live data, that every row leads to its chat, PR, run or card, that
// the open drawer follows changes without a reload, and that it only navigates. Checks text
// contrast, overflow and console errors at 1440 and 390, under a dark and a light preference.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-live-plan-panel.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  env,
  fixture,
  log,
  open,
  reload,
  resize,
  runProof,
  source,
  temporary,
  until,
} from './lib/sessions-proof-stack.mjs';

const farm = path.join(temporary, 'farm');
for (const marker of ['CLAUDE.md', 'scripts/dev.sh', 'services/gateway/package.json']) {
  mkdirSync(path.dirname(path.join(farm, marker)), { recursive: true });
  writeFileSync(path.join(farm, marker), marker.endsWith('.json') ? '{}' : '');
}
const project = path.join(farm, 'projects', 'demo-app-farm');
mkdirSync(project, { recursive: true });
writeFileSync(
  path.join(project, 'project.json'),
  JSON.stringify({
    name: 'demo-app-farm',
    default_branch: 'main',
    repo_url: 'https://github.com/acme/app',
  }),
);
Object.assign(env, {
  FARMSLOT_ROOT: farm,
  FARMSLOT_PROJECTS_DIR: path.dirname(project),
  FARMSLOT_WORK_GRAPH_DIR: path.join(farm, '.work-graphs'),
  FARMSLOT_BACKLOG_FILE: path.join(farm, '.backlog.json'),
  XDG_STATE_HOME: path.join(temporary, 'state'),
});

const card = {
  version: 1,
  kind: 'choice',
  id: 'rollout',
  title: 'Which rollout?',
  questions: [{ id: 'q', prompt: 'Pick', options: [{ label: 'Beta' }, { label: 'Everyone' }] }],
};
const runner = path.join(fixture.cwd, 'codex');
const emitting = readFileSync(runner, 'utf8')
  .replace('i<300;i++', 'i<1;i++')
  .replace(
    "delta:'x'",
    `delta:${JSON.stringify(`\`\`\`farmslot-card\n${JSON.stringify(card)}\n\`\`\``)}`,
  );
assert.ok(emitting.includes('farmslot-card'), 'the fixture runner writes the card');
writeFileSync(runner, emitting);

const DRAWER = "id('native-live-plan-drawer')";
const STATE = `const drawer=${DRAWER};
  const section=n=>{const s=drawer?.querySelector('[data-testid=native-live-plan-section-'+n+']');
    return {title:text(s?.querySelector('h4,button')),
      groups:[...s?.querySelectorAll('[data-testid=native-live-plan-group]')??[]].map(text),
      rows:[...s?.querySelectorAll('[data-testid=native-live-plan-row]')??[]].map(e=>({
        key:e.dataset.key,text:text(e.querySelector('.live-plan-open')??e),
        links:[...e.querySelectorAll('a')].map(a=>[text(a).slice(0,8),a.getAttribute('href')])}))};};
  return {open:Boolean(drawer),toggle:text(id('native-live-plan-toggle')),
    calls:section('needs-your-call'),flight:section('in-flight'),next:section('up-next'),
    shipped:section('shipped-today'),plan:drawer?.querySelector('[data-testid=native-live-plan-graph-link]')?.getAttribute('href'),
    buttons:[...drawer?.querySelectorAll('button')??[]].map(text),
    inside:!drawer||[...drawer.querySelectorAll('*')].every(e=>!shown(e)||e.getBoundingClientRect().right<=innerWidth+1),
    card:all.filter(e=>e.tagName==='NATIVE-INTERACTIVE-CARD').some(e=>{const b=e.getBoundingClientRect();return b.height>0&&b.top<innerHeight&&b.bottom>0;})};`;

/** The lowest contrast of any words in the drawer, measured on what is painted behind them. */
const CONTRAST = `
  const canvas=new OffscreenCanvas(1,1).getContext('2d',{willReadFrequently:true});
  const over=(below,color)=>{canvas.fillStyle='rgb('+below.join()+')';canvas.fillRect(0,0,1,1);
    canvas.fillStyle=color;canvas.fillRect(0,0,1,1);return [...canvas.getImageData(0,0,1,1).data].slice(0,3);};
  const lum=c=>{const [r,g,b]=c.map(v=>(v/=255)<=0.04045?v/12.92:((v+0.055)/1.055)**2.4);
    return 0.2126*r+0.7152*g+0.0722*b;};
  const ratio=(a,b)=>{const [x,y]=[lum(a),lum(b)].sort((p,q)=>q-p);return (x+0.05)/(y+0.05);};
  const behind=e=>{const layers=[];for(let n=e;n;n=n.parentElement??n.getRootNode().host)
    layers.push(getComputedStyle(n).backgroundColor);return layers.reverse().reduce(over,[0,0,0]);};
  const words=[...${DRAWER}.querySelectorAll('*')].filter(e=>shown(e)&&
    [...e.childNodes].some(n=>n.nodeType===3&&n.data.trim()));
  const measured=words.map(e=>{const b=behind(e);
    return [ratio(over(b,getComputedStyle(e).color),b),e.localName+':'+text(e).slice(0,40)];}).sort(([a],[b])=>a-b);
  return {count:measured.length,lowest:measured[0]};`;

const row = (section, key) => section.rows.find((entry) => entry.key === key);
const rowButton = (key, find = '.live-plan-open') =>
  `${DRAWER}?.querySelector('[data-key="${key}"]')?.querySelector('${find}')`;

async function prove({ call, create, page, drive, runs }) {
  const target = ({ id }) => ({ sessionId: id, executionNodeId: 'local' });
  const send = (session, text) =>
    call('native.session.send', { ...target(session), commandId: crypto.randomUUID(), text });
  const pr = (repo, number) => ({
    host: 'github.com',
    repo,
    number,
    url: `https://github.com/${repo}/pull/${number}`,
    role: 'created',
  });
  const { session: lead } = await until(() => create({ name: 'Lead' }), 'Lead', 90_000);
  const lane = async (name, workLinks) => {
    const params = { name, hierarchy: { parentSessionId: lead.id, laneLabel: name }, workLinks };
    return (await until(() => create(params), name, 60_000)).session;
  };
  await send(lead, 'propose a rollout');
  const listed = async ({ id }) =>
    (await call('native.session.list', {})).sessions.find((entry) => entry.id === id);
  await until(async () => (await listed(lead)).state === 'idle', 'the Lead is idle');

  const api = await lane('api lane', { repo: 'acme/app', runIds: [runs.review] });
  const export21 = await lane('export lane', { repo: 'acme/app', prs: [pr('acme/app', 21)] });
  const docs = await lane('docs lane', { repo: 'acme/docs', prs: [pr('acme/docs', 3)] });
  const asking = await lane('asking lane', { repo: 'acme/docs' });
  await call('native.session.close', target(docs));
  await send(asking, 'approval');
  // Turns started from here on keep running.
  writeFileSync(path.join(fixture.cwd, '.manual-turns'), '');
  await send(api, 'work');
  await call('workGraph.addNode', {
    graphId: 'wg_live_plan',
    kind: 'session',
    session: { nativeSessionId: lead.id, executionNodeId: 'local', role: 'lead', label: 'Lead' },
  });
  const pinned = { graphId: 'wg_live_plan', cardId: 'ship', pinned: true };
  await call('workGraph.card.upsert', {
    ...pinned,
    card: { version: 1, kind: 'confirm', title: 'Ship the exports?' },
  });

  const chat = `#native?sessionId=${lead.id}&executionNodeId=local`;
  const key = ({ id }) => `session:local/${id}`;
  await resize(page, 1440, 900, false);
  await open({ page }, chat);
  await drive.reach((s) => !s.open && s.toggle === 'Live Plan', 'closed by default');
  const loaded = () =>
    page.evaluate(
      "performance.getEntriesByType('resource').some(e=>e.name.includes('native-live-plan-drawer'))",
    );
  assert.equal(await loaded(), false, 'the drawer chunk is not loaded before it is opened');
  await drive.click("id('native-live-plan-toggle')");
  const full = (s) =>
    s.calls.rows.length === 4 &&
    s.flight.rows.length === 3 &&
    s.next.rows.length === 3 &&
    s.shipped.title === 'Shipped Today (3)';
  const seen = await drive.reach(full, 'four populated sections');
  assert.equal(await loaded(), true);

  assert.match(seen.calls.rows[0].text, /^Which rollout\?.*Choice$/);
  assert.match(row(seen.calls, 'plan-card:wg_live_plan/ship').text, /Ship the exports\?.*Confirm/);
  assert.match(row(seen.calls, key(asking)).text, /asking lane Waiting on your answer/);
  assert.match(row(seen.calls, `run:${runs.gate}`).text, /APP-12 Approve publication/);
  assert.deepEqual(seen.flight.groups, ['acme/app']);
  assert.match(row(seen.flight, key(api)).text, /api lane Working.*running/);
  assert.match(
    row(seen.flight, `run:${runs.review}`).text,
    /APP-14 .*CI 28\/30, 1 failed, 1 pending · review round 2\/5 reviewing/,
  );
  assert.match(
    row(seen.flight, 'pr:acme/app#21').text,
    /CI 30\/30 · approved · from export lane \(chat idle\) open/,
  );
  assert.deepEqual(
    seen.next.rows.map((entry) => entry.text),
    [
      'Remove the old report page Ready to start queued',
      'Show exports in Settings Waits on PR #14 to merge · unblocks Document exports waiting',
      'Document exports Waits on Show exports in Settings waiting',
    ],
  );
  assert.equal(seen.plan, '#plan?graph=wg_live_plan');
  assert.deepEqual(
    seen.buttons.filter((label) => !/^Which rollout/.test(label)),
    ['Close', 'Shipped Today (3)'],
  );
  log('sections', 'filled from live data; no row can approve, merge or publish');

  // Live: a lane that stops asking and a card the Lead retires leave the open drawer by themselves.
  await call('native.session.interrupt', target(asking));
  await call('workGraph.card.transition', { ...pinned, receiptStatus: 'dismissed' });
  await drive.reach((s) => s.calls.rows.length === 2, 'answered items leave the open drawer');
  const step = ['--step', 'Read the docs', '--step', 'Write the page'];
  execFileSync(
    process.execPath,
    [
      ...['--import', fileURLToPath(import.meta.resolve('tsx'))],
      path.join(source, 'packages/cli/bin/farmslot.mjs'),
      ...['work', 'init', '--title', 'Docs page', ...step],
    ],
    {
      cwd: fixture.cwd,
      env: {
        ...env,
        OBSERVABLE_WORK_ROOT: path.join(
          ...[env.XDG_STATE_HOME, 'observable-work', 'v1', 'sessions', asking.id],
        ),
      },
    },
  );
  const quiet = await drive.reach(
    (s) => /0\/2 Read the docs/.test(row(s.flight, key(asking))?.text),
    'an idle lane without a PR keeps a row with its step and count',
  );
  assert.match(row(quiet.flight, key(asking)).text, /asking lane 0\/2 Read the docs idle <?\d+m/);
  assert.equal(quiet.flight.rows.at(-1).key, key(asking), 'after the rows that move');
  assert.equal(row(quiet.flight, key(lead)), undefined, 'the Lead is not its own lane');
  log('live', 'without a reload');

  const checked = [];
  const theme = (value) =>
    page.session.call('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value }],
    });
  const shot = async (name) => {
    await drive.shot(name);
    const { inside } = await drive.state();
    assert.ok(inside, `${name}: nothing leaves the drawer`);
    const { count, lowest } = await drive.read(CONTRAST);
    assert.ok(count > 20, `${name}: words were measured`);
    assert.ok(lowest[0] >= 4.5, `${name}: contrast ${lowest}`);
    checked.push({ name, count, lowest });
  };
  for (const [width, height, mobile] of [
    [1440, 1000, false],
    [390, 844, true],
  ])
    for (const scheme of ['dark', 'light']) {
      await resize(page, width, height, mobile);
      await theme(scheme);
      await open({ page }, `${chat}&livePlan=open`);
      await drive.reach((s) => s.flight.rows.length === 4 && s.next.rows.length === 3, 'restored');
      await shot(`${width}-${scheme}-collapsed`);
      await drive.click("id('native-live-plan-shipped-toggle')");
      const { shipped } = await drive.reach((s) => s.shipped.rows.length === 3, 'expanded');
      assert.deepEqual(
        shipped.rows.map((entry) => entry.key),
        [`run:${runs.merged}`, 'pr:acme/docs#3', key(docs)],
      );
      await shot(`${width}-${scheme}-shipped`);
      await drive.click("id('native-live-plan-shipped-toggle')");
      await drive.reach((s) => s.shipped.rows.length === 0, 'collapsed again');
    }

  // Every kind of jump, by a real press.
  const cardRow = "[...id('native-live-plan-drawer').querySelectorAll('button.live-plan-open')][0]";
  await drive.click(cardRow);
  await drive.reach((s) => !s.open && s.card, 'a phone shows the card the drawer covered');
  await resize(page, 1440, 1000, false);
  await theme('dark');
  const panel = async () => {
    await open({ page }, `${chat}&livePlan=open`);
    return drive.reach((s) => s.flight.rows.length === 4, 'the open drawer');
  };
  const { flight, next } = await panel();
  assert.ok(
    row(flight, 'pr:acme/app#21').links.some(
      ([, to]) => to === 'https://github.com/acme/app/pull/21',
    ),
  );
  assert.ok(row(next, 'node:ui').links.some(([label]) => label === 'PR #14'));
  await drive.click(cardRow);
  await drive.reach((s) => s.open && s.card, 'on a desktop the drawer stays beside the card');
  await drive.click(rowButton(key(api)));
  await drive.reach((s) => s.hash.includes(api.id), 'a lane opens its chat');
  await panel();
  await drive.click(rowButton('pr:acme/app#21', '.live-plan-jump'));
  await drive.reach((s) => s.hash.includes(export21.id), 'a PR row opens the chat it came from');
  await panel();
  await drive.click(rowButton(`run:${runs.review}`));
  await drive.reach((s) => s.hash.startsWith(`#run/${runs.review}`), 'a run row opens the run');
  await panel();
  await drive.click("id('native-live-plan-graph-link')");
  await drive.reach((s) => s.hash.startsWith('#plan?') && s.hash.includes('wg_live_plan'), 'Plan');
  log('jumps', 'card, chat, PR chat, run and Plan');

  await panel();
  await reload({ page });
  await drive.reach((s) => s.open, 'a reload keeps it open');
  await drive.click("id('native-live-plan-close')");
  await drive.reach((s) => !s.open && !s.hash.includes('livePlan'), 'Close');
  rmSync(path.join(fixture.cwd, '.manual-turns'));
  return { checked };
}

await runProof('apps/command-center/scripts/live-plan-proof-fixture.mts', STATE, prove, {
  built: true,
});
