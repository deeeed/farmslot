// Voice in text fields: the microphone beside a card's custom answer, a decision's reason and the
// planning prompts. End to end, as prove-voice-composer.mjs. Run: node scripts/build-ui-atomic.mjs, then
//   node --import tsx apps/command-center/ui/scripts/prove-voice-fields.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

// First: it names the ports before the stack reads them.
const { runVoiceProof } = await import('./voice-proof-stack.mjs');
const { log, reload, resize, until } = await import('../../scripts/lib/sessions-proof-stack.mjs');
const { released, WATCH_OPEN } = await import('../../scripts/lib/voice-proof-microphone.mjs');

const SPOKEN = 'Only the login screens.';
const ID = (name) => `id('${name}')`;
/** The microphone of the field with this test id. */
const MIC = (field) => `${ID(field)}?.closest('voice-field')?.shadowRoot.querySelector('.mic')`;
const CUSTOM = 'interactive-choice-custom';
const REASON = 'result-accept-reason';

const STATE = `const field=n=>{const f=id(n),v=f?.closest('voice-field'),m=v?.shadowRoot.querySelector('.mic');
    return f?{value:f.value,pressed:m?.getAttribute('aria-pressed'),disabled:m?.disabled,
      bar:Boolean(v.shadowRoot.querySelector('.voice-bar--recording')),
      clip:text(v.shadowRoot.querySelector('[data-testid="voice-clip-stage"]')),}:null;};
  return {custom:field('${CUSTOM}'),reason:field('${REASON}'),fold:field('fold-reason'),
    plan:field('plan-prompt-input'),quickAsk:field('cc-quick-asks-new-prompt'),
    addQuickAsk:Boolean(id('cc-quick-asks-add')),bars:ids('native-voice-bar').length,
    ready:id('result-action-accept-result')?.querySelector('button')?.disabled===false,
    canSend:id('${CUSTOM}')?.closest('section').querySelector('[data-testid="interactive-card-submit"]').disabled===false};`;

/** The lazy files of the recorder that the page has asked for. */
const VOICE_FILES = `performance.getEntriesByType('resource').map(r=>r.name.split('/').pop())
  .filter(n=>/^(field-dictation|voice-(waveform|clips|engine|recorder)|tinyasr)/.test(n))`;

/** How many bars of sound the waveform shows, and where the bar and its field are. */
const WAVE = `const c=${ID('native-voice-waveform')};if(!c||c.width!==c.clientWidth||!c.width)return null;
  const {data}=c.getContext('2d').getImageData(0,0,c.width,c.height);let loud=0;
  for(let x=0;x<c.width;x+=1){let n=0;for(let y=0;y<c.height;y+=1)if(data[(y*c.width+x)*4+3]>100)n+=1;if(n>5)loud+=1;}
  const box=e=>{const {left,right,top,bottom}=e.getBoundingClientRect();return {left,right,top,bottom};};
  return {loud,width:c.width,bar:box(${ID('native-voice-bar')}),stop:box(${ID('native-voice-stop')}),cancel:box(${ID('native-voice-cancel')})};`;

async function go({ page }, hash) {
  await page.evaluate(`void (location.hash=${JSON.stringify(hash)})`);
}

/** A waveform with sound in it, and a bar that fits the page once it has its new width. */
async function hearsSound({ drive }, width) {
  let wave;
  const fits = (box) => box.left >= 0 && box.right <= width;
  await until(
    async () => {
      wave = await drive.read(WAVE);
      return wave?.loud > 15 && [wave.bar, wave.stop, wave.cancel].every(fits);
    },
    `a live waveform at ${width}px`,
    10_000,
  ).catch(async (error) => {
    await drive.shot('failure');
    throw new Error(`${error.message}: ${JSON.stringify(wave)}`);
  });
  return { loud: wave.loud, width: wave.width };
}

/** Nothing of the recorder loads until a press; the text lands in the card and can be sent. */
async function customAnswer(context) {
  const { page, drive } = context;
  await go(context, '#dev/interactive-cards');
  await drive.reach((s) => s.custom, 'the card', 60_000);
  await page.evaluate(WATCH_OPEN);
  const before = await page.evaluate(VOICE_FILES);
  assert.ok(!before.some((name) => /^(field-dictation|voice-waveform)/.test(name)), `${before}`);
  assert.equal((await drive.state()).canSend, false, 'nothing is chosen yet');
  await drive.shot('1-card');
  await drive.click(MIC(CUSTOM));
  await drive.reach((s) => s.custom.bar, 'a recording in the card');
  const after = await page.evaluate(VOICE_FILES);
  assert.ok(
    after.some((name) => name.startsWith('field-dictation')),
    `${after}`,
  );
  const wide = await hearsSound(context, 1440);
  await drive.shot('2-card-recording');
  await resize(page, 390, 844, true);
  const narrow = await hearsSound(context, 390);
  await drive.shot('3-card-recording-390');
  await drive.click(ID('native-voice-stop'));
  const done = await drive.reach((s) => s.custom.value, 'the transcript');
  assert.deepEqual([done.custom.value, done.canSend], [SPOKEN, true]);
  await drive.shot('4-card-text-390');
  await resize(page, 1440, 900, false);
  await released(page, 1, 'Stop');
  await drive.type(ID(CUSTOM), ' And logout. ');
  const typed = (await drive.state()).custom.value;
  assert.ok(typed.length > SPOKEN.length, 'typing goes on after the dictation');
  await drive.click(MIC(CUSTOM));
  await drive.reach((s) => s.custom.bar, 'a second recording');
  await drive.click(ID('native-voice-cancel'));
  const cancelled = await drive.reach((s) => !s.bars, 'a cancelled recording');
  assert.deepEqual([cancelled.custom.value, cancelled.custom.clip], [typed, '']);
  await released(page, 2, 'Cancel');
  return { before, after, wide, narrow, value: done.custom.value };
}

/** Puts the real decision panel, which a run detail loads, beside the cards. */
async function showReason(page) {
  await page.evaluate(`(async()=>{
    const back=location.hash;location.hash='#run/none';
    await customElements.whenDefined('result-decision-panel');location.hash=back;})()`);
  await page.evaluate(`void (()=>{const p=document.createElement('result-decision-panel');
    p.view={decisionId:'d1',reason:'The review found one open problem.',detail:null,
      delivered:{label:'Delivered',value:'abc1234'},actions:[{id:'accept-result',label:'Accept result',
        style:'secondary',available:true,requiresReason:true}]};
    p.style.cssText='position:fixed;left:0;right:0;bottom:0;z-index:99999;padding:12px;background:#12121a';
    document.body.append(p);window.panel=p;})()`);
}

/** A reason takes the microphone from the card; the card keeps what it heard and can still use it. */
async function handoff(context) {
  const { page, drive, say } = context;
  await showReason(page);
  await drive.reach((s) => s.custom && s.reason, 'both fields', 30_000);
  const text = 'The flaky test is known.';
  say(text);
  await drive.click(MIC(CUSTOM));
  await drive.reach((s) => s.custom.bar, 'a recording in the card');
  await delay(500);
  await drive.click(MIC(REASON));
  const moved = await drive.reach((s) => s.reason.bar && !s.custom.bar, 'the handoff');
  assert.equal(moved.bars, 1, 'one recording on the page');
  assert.match(moved.custom.clip, /another one began/);
  const live = `window.tracks.filter(t=>t.readyState==='live').length`;
  assert.equal(await page.evaluate(live), 1, 'one open microphone');
  await hearsSound(context, 1440);
  await drive.shot('5-handoff');
  await resize(page, 390, 844, true);
  await hearsSound(context, 390);
  await drive.shot('6-handoff-390');
  await drive.click(ID('native-voice-stop'));
  const done = await drive.reach((s) => s.reason.value, 'the reason');
  assert.deepEqual([done.reason.value, done.ready], [text, true]);
  assert.notEqual(done.custom.clip, '', 'the card still has its recording');
  await drive.shot('7-reason-390');
  await resize(page, 1440, 900, false);
  await drive.shot('8-reason');
  // Another decision in the same panel: what was being said for the old one is not for it.
  await drive.click(MIC(REASON));
  await drive.reach((s) => s.reason.bar, 'a recording for the first decision');
  await page.evaluate(`void (window.panel.view={...window.panel.view,decisionId:'d2'})`);
  const next = await drive.reach((s) => !s.bars && s.reason.value === '', 'the next decision');
  assert.equal(next.reason.clip, '');
  // A field that goes takes its recording and the microphone with it.
  await drive.click(MIC(REASON));
  await drive.reach((s) => s.reason.bar, 'a recording');
  await page.evaluate('window.panel.remove()');
  await until(() => page.evaluate(`!(${live})`), 'a closed microphone');
  return { card: moved.custom.clip, reason: done.reason.value };
}

const showDisclosure = (page) =>
  page.evaluate(`void (()=>{const d=document.createElement('details');d.open=true;d.id='fold';
    d.style.cssText='position:fixed;left:0;right:0;bottom:0;z-index:99999;padding:12px;background:#12121a';
    d.innerHTML='<summary>Issue</summary><voice-field><textarea data-testid="fold-reason"></textarea></voice-field>';
    document.body.append(d);})()`);

/** A disclosure that closes over its field ends the recording, which waits for a choice. */
async function folding({ page, drive }) {
  await showDisclosure(page);
  await drive.click(MIC('fold-reason'));
  await drive.reach((s) => s.fold?.bar, 'a recording in the disclosure');
  await delay(500);
  await drive.click(`document.querySelector('#fold summary')`);
  const closed = await drive.reach((s) => !s.bars, 'a recording that ended');
  assert.match(closed.fold.clip, /its field was closed/);
  assert.equal(closed.fold.value, '');
  const live = `window.tracks.filter(t=>t.readyState==='live').length`;
  assert.equal(await page.evaluate(live), 0, 'a closed microphone');
  await page.evaluate(`document.getElementById('fold').remove()`);
  return { clip: closed.fold.clip };
}

/** It closes on a fresh page while the first press still loads the recorder: nothing records. */
async function foldedWhileLoading(context) {
  const { page, drive } = context;
  await reload(context);
  await go(context, '#dev/interactive-cards');
  await drive.reach((s) => s.custom, 'the cards again', 60_000);
  await page.evaluate(WATCH_OPEN);
  const mic = `document.querySelector('#fold voice-field').shadowRoot?.querySelector('.mic')`;
  const loaded = async () => (await page.evaluate(VOICE_FILES)).join();
  assert.doesNotMatch(await loaded(), /field-dictation/);
  await showDisclosure(page);
  await until(() => page.evaluate(`Boolean(${mic})`), 'its microphone');
  await page.evaluate(`void (${mic}.click(),document.getElementById('fold').open=false)`);
  await until(async () => /field-dictation/.test(await loaded()), 'the recorder');
  await until(() => page.evaluate(`!${mic}.disabled`), 'the end of the load');
  await delay(500);
  const { bars, fold } = await drive.state();
  const opened = await page.evaluate('window.tracks?.length ?? 0');
  assert.deepEqual([bars, fold.pressed, opened], [0, 'false', 0]);
  await page.evaluate(`document.getElementById('fold').remove()`);
  return { opened };
}

/** Two planning prompts at both widths, on their own pages. */
async function planning(context) {
  const { page, drive, say } = context;
  say(SPOKEN);
  const said = {};
  for (const [name, hash, id] of [
    ['plan', '#plan', 'plan-prompt-input'],
    ['quickAsk', '#config/settings?section=quick-asks', 'cc-quick-asks-new-prompt'],
  ]) {
    await go(context, hash);
    await drive.reach((s) => s[name] || s.addQuickAsk, name, 30_000);
    if (!(await drive.state())[name]) await drive.click(ID('cc-quick-asks-add'));
    await drive.click(MIC(id));
    await drive.reach((s) => s[name].bar, `a recording in ${name}`);
    await hearsSound(context, 1440);
    await drive.shot(`9-${name}`);
    await resize(page, 390, 844, true);
    await hearsSound(context, 390);
    await drive.shot(`9-${name}-390`);
    await drive.click(ID('native-voice-stop'));
    said[name] = (await drive.reach((s) => s[name].value, `the text of ${name}`))[name].value;
    assert.equal(said[name], SPOKEN);
    await resize(page, 1440, 900, false);
  }
  return said;
}

await runVoiceProof(STATE, SPOKEN, async (context) => {
  await resize(context.page, 1440, 900, false);
  const results = {};
  for (const step of [customAnswer, handoff, folding, planning, foldedWhileLoading]) {
    results[step.name] = await step(context);
    log(step.name, JSON.stringify(results[step.name]));
  }
  return results;
});
