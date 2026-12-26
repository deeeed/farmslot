// Changing a chat's model from its header, and continuing the chat in another runner, end to end on
// the built bundle: a private gateway and native host, chats on fixture runners, real pointer and
// text input, at 1440 and 390 wide. Proves what each runner was really started with, that a running
// turn blocks the change, that the handover quotes the chat, and that a workspace's privacy tier
// refuses an account and leaves the chat open.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-chat-model-and-runner.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { at } from './lib/front-door-stack.mjs';
import { fixture, log, open, resize, runProof, until } from './lib/sessions-proof-stack.mjs';

// A second runner that answers every turn, in place of the stub that refuses to start.
writeFileSync(
  path.join(fixture.cwd, 'claude'),
  `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.1.354 (Claude Code)'); process.exit(0); }
if (!args.includes('--input-format')) process.exit(64);
const after = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const sid = after('--resume') ?? after('--session-id');
fs.writeFileSync('claude-start.json', JSON.stringify({ model: after('--model') ?? null }));
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'control_request')
    send({ type: 'control_response', response: { request_id: m.request_id, subtype: 'success', response: {} } });
  if (m.type !== 'user') return;
  fs.appendFileSync('claude-inputs', JSON.stringify(m.message.content) + '\\n');
  send({ ...m, session_id: sid });
  send({ type: 'assistant', session_id: sid, message: { content: [{ type: 'text', text: 'Picked up here.' }] } });
  send({ type: 'result', session_id: sid, subtype: 'success', is_error: false, result: 'ok' });
});
`,
  { mode: 0o700 },
);

const DIALOG = "id('native-session-model-dialog')";
const PANEL = "id('native-session-rollover')";
const STATE = `const view=all.find(e=>e.tagName==='NATIVE-SESSION-VIEW');const dialog=${DIALOG};
  const pick=n=>all.filter(e=>e.dataset?.testid===n&&shown(e)).flatMap(e=>[...e.querySelectorAll('button')]);
  const on=n=>pick(n).filter(e=>e.getAttribute('aria-pressed')==='true'||e.classList.contains('active')).map(text);
  return {selected:view?.selectedId??'',session:view?.session?.state??'',model:view?.session?.model??'',
    open:id('native-session-model-open')?.getAttribute('aria-label')??'',dialog:text(dialog),
    modal:Boolean(dialog?.matches(':modal')),
    models:pick('review-dispatch-model').map(text),model_on:on('review-dispatch-model'),
    locked:pick('review-dispatch-model').every(e=>e.disabled),
    apply:Boolean(id('native-session-model-apply')&&!id('native-session-model-apply').disabled),
    panel:text(${PANEL}),confirm:text(id('native-session-rollover-confirm')),
    error:text(id('native-session-rollover-error'))};`;

/** The lowest contrast of any enabled words in a surface, against what is painted behind them. */
const contrast = (surface) => `
  const canvas=new OffscreenCanvas(1,1).getContext('2d',{willReadFrequently:true});
  const over=(below,color)=>{canvas.fillStyle='rgb('+below.join()+')';canvas.fillRect(0,0,1,1);
    canvas.fillStyle=color;canvas.fillRect(0,0,1,1);return [...canvas.getImageData(0,0,1,1).data].slice(0,3);};
  const lum=c=>{const [r,g,b]=c.map(v=>(v/=255)<=0.04045?v/12.92:((v+0.055)/1.055)**2.4);
    return 0.2126*r+0.7152*g+0.0722*b;};
  const ratio=(a,b)=>{const [x,y]=[lum(a),lum(b)].sort((p,q)=>q-p);return (x+0.05)/(y+0.05);};
  const behind=e=>{const layers=[];for(let n=e;n;n=n.parentElement??n.getRootNode().host)
    layers.push(getComputedStyle(n).backgroundColor);return layers.reverse().reduce(over,[0,0,0]);};
  const top=${surface};
  const measured=[top,...walk(top)].filter(e=>shown(e)&&!e.disabled&&
    [...e.childNodes].some(n=>n.nodeType===3&&n.data.trim())).map(e=>{const b=behind(e);
    return [ratio(over(b,getComputedStyle(e).color),b),e.localName+':'+text(e).slice(0,40)];}).sort(([a],[b])=>a-b);
  const wide=[top,...walk(top)].filter(e=>shown(e)&&e.getBoundingClientRect().right>innerWidth+1).map(e=>e.localName);
  return {count:measured.length,lowest:measured[0],wide};`;

const WORK = at('work-repo');

async function prove({ call, create, page, drive }) {
  const { click, reach, read } = drive;
  const target = (id) => ({ sessionId: id, executionNodeId: 'local' });
  const info = async (id) =>
    (await call('native.session.list', {})).sessions.find((session) => session.id === id);
  const choice = (group, label) =>
    `ids('${group}').flatMap(e=>[...e.querySelectorAll('button')]).find(e=>text(e).startsWith(${JSON.stringify(label)}))`;
  const readable = async (surface, label) => {
    const seen = await read(contrast(surface));
    assert.ok(seen.count > 2 && seen.lowest[0] >= 4.5, `${label}: ${JSON.stringify(seen)}`);
    assert.deepEqual(seen.wide, [], `${label} fits the screen`);
    return seen.lowest;
  };
  const chat = async (name, cwd) => {
    mkdirSync(cwd, { recursive: true });
    const { session } = await until(() => create({ name, cwd }), `chat ${name}`, 90_000);
    await say(session.id, 'Fix the login page');
    await until(async () => (await info(session.id)).state === 'idle', `${name} idle`);
    return session.id;
  };
  const say = (id, text) =>
    call('native.session.send', { ...target(id), commandId: crypto.randomUUID(), text });
  const visit = (id) => open({ page }, `#native?sessionId=${id}&executionNodeId=local`);
  const openModel = async () => {
    await click("id('native-session-model-open')");
    return reach((s) => s.modal && s.models.length > 1, 'the model dialog');
  };
  const results = {};

  for (const [size, width, height, mobile] of [
    ['1440', 1440, 900, false],
    ['390', 390, 844, true],
  ]) {
    await resize(page, width, height, mobile);
    const cwd = at(`repo-${size}`);
    const id = await chat(`login-${size}`, cwd);
    const started = () =>
      JSON.parse(readFileSync(path.join(cwd, 'native-start.json'), 'utf8')).params;
    await visit(id);
    await reach((s) => s.selected === id && s.open, `${size}: the model button`);
    await drive.shot(`${size}-1-header`);

    // A turn under way: the choices are shown and locked.
    writeFileSync(path.join(cwd, '.manual-turns'), '');
    await say(id, 'And the logout');
    await reach((s) => s.session === 'running', 'a running turn');
    const busy = await openModel();
    assert.match(busy.dialog, /Wait for the current turn to finish/);
    assert.deepEqual([busy.locked, busy.apply], [true, false]);
    // The catalog is this machine's; any listed model that is not the default will do.
    const model = busy.models.slice(1).find((name) => !busy.models[0].endsWith(name));
    const refused = await call('native.session.setModel', { ...target(id), model }).then(
      () => null,
      (error) => error.code,
    );
    assert.equal(refused, 'NATIVE_SESSION_BUSY');
    writeFileSync(path.join(cwd, readFileSync(path.join(cwd, '.turn-ready'), 'utf8')), '');
    const ready = await reach((s) => s.session === 'idle' && !s.locked, 'unlocked in place');
    assert.equal(ready.apply, false, 'nothing chosen yet');
    results[size] = { dialog: await readable(DIALOG, `${size} dialog`) };

    await click(choice('review-dispatch-model', model));
    await reach((s) => s.apply, 'a change to apply');
    await drive.shot(`${size}-2-model-dialog`);
    await click("id('native-session-model-apply')");
    const applied = await reach((s) => !s.modal && s.model === model, 'the new model');
    assert.ok(applied.open.includes(model), applied.open);
    const { events } = await call('native.session.read', target(id));
    const switched = events.find((event) => event.type === 'model.switched');
    assert.equal(switched.data.toModel, model);
    results[size].event = switched.data;

    // The next message resumes the same conversation on it.
    const before = started();
    await drive.type("id('native-message')", 'Now the signup');
    await click("id('native-send')");
    await reach((s) => s.session === 'running', 'the resumed turn');
    assert.match(readFileSync(path.join(cwd, 'inputs'), 'utf8'), /Now the signup/);
    assert.equal(started().model, model);
    assert.ok(started().threadId, 'resumed, not started afresh');
    results[size].resumed = { from: before.model ?? null, to: started().model };
    writeFileSync(path.join(cwd, await until(() => turnGate(cwd), 'turn gate')), '');
    log(`${size}: model changed`, JSON.stringify(results[size]));

    // Another runner takes over, with the end of this chat.
    const current = await reach((s) => s.session === 'idle' && s.selected, 'idle again');
    await openModel();
    await click("id('native-session-continue-elsewhere')");
    await reach((s) => /Continue ".*" on /.test(s.panel) && s.models.length > 1, 'the panel');
    await click(choice('review-dispatch-runner', 'claude'));
    await reach((s) => /Continue ".*" on claude\?/.test(s.panel), 'Claude as the target');
    results[size].panel = await readable(PANEL, `${size} panel`);
    await drive.shot(`${size}-3-continue`);
    await click("id('native-session-rollover-confirm')");
    const next = await reach(
      (s) => s.selected && s.selected !== current.selected && s.session === 'idle',
      'the new chat',
      60_000,
    );
    const successor = await info(next.selected);
    assert.deepEqual([successor.runner, successor.name], ['claude', `login-${size}`]);
    assert.equal((await info(current.selected)).state, 'closed');
    const brief = readFileSync(path.join(cwd, 'claude-inputs'), 'utf8');
    assert.match(brief, /Recent messages, oldest first.*User: Now the signup/);
    await drive.shot(`${size}-4-continued`);
    log(`${size}: continued on claude`);

    // This workspace is the employer's; the node's own account is personal.
    const work = await chat(`work-${size}`, path.join(WORK, size));
    const count = (await call('native.session.list', {})).sessions.length;
    await visit(work);
    await reach((s) => s.selected === work && s.open, 'the work chat');
    await openModel();
    await click("id('native-session-continue-elsewhere')");
    await reach((s) => s.confirm === 'Continue there', 'the panel');
    await click("id('native-session-rollover-confirm')");
    const denied = await reach((s) => s.error, 'refused');
    assert.match(denied.error, /this one stays open.*not permitted for privacy tier "employer"/);
    assert.equal(denied.locked, false, 'another target can be chosen');
    assert.equal((await info(work)).state, 'idle');
    assert.equal((await call('native.session.list', {})).sessions.length, count);
    await drive.shot(`${size}-5-refused`);
    results[size].refused = denied.error;
    log(`${size}: privacy tier refused`, denied.error);
  }
  return results;
}

/** The release file the fixture waits for, once its turn is at the gate. */
function turnGate(cwd) {
  try {
    return readFileSync(path.join(cwd, '.turn-ready'), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return ''; // Not there yet.
    throw error;
  }
}

mkdirSync(at('projects/proof-work'), { recursive: true });
writeFileSync(
  at('projects/proof-work/project.json'),
  JSON.stringify({
    name: 'proof-work',
    default_branch: 'main',
    privacy_tier: 'employer',
    worktree_base: WORK,
  }),
);
await runProof('apps/command-center/scripts/sessions-workbench-proof-fixture.mts', STATE, prove, {
  built: true,
});
