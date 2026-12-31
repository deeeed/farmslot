// Voice in the chat composer: one microphone button, a shortcut that works while typing, and the
// microphone chosen in Settings, which can be tested there, and the waveform of a recording. End to end: a private gateway with a speech service, the built UI
// and a headless Chrome this script starts, with Chrome's fake microphones and real key presses.
// Run: node scripts/build-ui-atomic.mjs, then
//   node --import tsx apps/command-center/ui/scripts/prove-voice-composer.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const cdpPort = Number((process.env.FARMSLOT_CDP_PORT ??= '9371'));
process.env.WORKBENCH_PROOF_GATEWAY_PORT ??= '8871';
process.env.WORKBENCH_PROOF_UI_PORT ??= '5871';
// First: it names the ports before the stack reads them.
const { env, log, resize, runProof, stopGateway, ui, until } =
  await import('../../scripts/lib/sessions-proof-stack.mjs');
const { fakeMicrophone, released, WATCH_OPEN } =
  await import('../../scripts/lib/voice-proof-microphone.mjs');
const { staleBuild, waveform } = await import('../../scripts/lib/voice-proof-waveform.mjs');
const { CdpSession } = await import('../../../../packages/recipe-runner/src/runtime/cdp.ts');

const SPOKEN = 'The gateway wrote this.';
const SETTINGS = '#config/settings?section=chat-composer';
const ID = (name) => `id('${name}')`;
const MIC = ID('native-voice-dictate');
const META = 4;
const [ALT_META, SHIFT_META] = [1 | META, 8 | META];
const VOICE = { key: '√', code: 'KeyV', windowsVirtualKeyCode: 86, modifiers: ALT_META };
const REBOUND = { key: 'E', code: 'KeyE', windowsVirtualKeyCode: 69, modifiers: SHIFT_META };

const STATE = `const composer=id('native-message'),mic=${MIC},keys=id('shortcut-keys-chat.voiceRecord');
  return {
    draft:composer?(composer.value??composer.textContent):null,
    mic:mic?{text:text(mic),icons:mic.querySelectorAll('svg').length,label:mic.getAttribute('aria-label'),
      tooltip:mic.dataset.tooltip,pressed:mic.getAttribute('aria-pressed'),disabled:mic.disabled,
      color:getComputedStyle(mic).color}:null,
    voiceButtons:all.filter(e=>e.classList?.contains('voice-btn')&&shown(e)).length,
    pills:mic?[...mic.closest('.actions').querySelectorAll('button')].map(text).filter(t=>/^(On device|Gateway|Voice)$/.test(t)):[],
    recording:Boolean(id('native-voice-stop')),
    bar:text(id('native-voice-bar')),
    clips:ids('voice-clip').length,
    failure:{stage:text(id('voice-clip-stage')),microphone:text(id('voice-clip-microphone')),
      settings:Boolean(id('voice-clip-microphone-settings'))},
    test:{button:text(id('cc-microphone-test')),input:text(id('cc-microphone-test-input')),
      level:id('cc-microphone-test-level')?.value??null,signal:id('cc-microphone-test-signal')?.dataset.signal??null,
      advice:text(id('cc-microphone-test-signal')),record:text(id('cc-microphone-test-record')),
      play:text(id('cc-microphone-test-play')),below:id('cc-voice-shortcut')?.getBoundingClientRect().top??null,error:text(id('cc-microphone-test-error'))},
    clipButtons:ids('voice-clip').flatMap(c=>[...c.querySelectorAll('button')].filter(shown).map(text)),
    dialog:all.some(e=>e.matches('[aria-modal="true"],dialog[open]')&&shown(e)),
    engines:['local','gateway'].filter(e=>id('cc-voice-engine-'+e)),
    engineRows:new Set(['local','gateway'].map(e=>id('cc-voice-engine-'+e)?.getBoundingClientRect().top)).size,
    microphones:ids('cc-voice-microphone').map(e=>text(e)+(e.getAttribute('aria-pressed')==='true'?'*':'')),
    unnamed:Boolean(id('cc-voice-microphone-names')),
    shortcut:text(id('cc-voice-shortcut')),
    keys:keys?text(keys):null,
  };`;

const profile = mkdtempSync(path.join(tmpdir(), 'voice-composer-chrome-'));
const { heardFile, hear } = fakeMicrophone(profile);
let spoken = SPOKEN;

/** The gateway's speech service, as an OpenAI-compatible server. */
const provider = createServer((request, response) => {
  request.resume().on('end', () => {
    response.setHeader('Content-Type', 'text/event-stream');
    response.end(`data: ${JSON.stringify({ type: 'transcript.text.done', text: spoken })}\n\n`);
  });
});

async function press(page, chord, { repeats = 0 } = {}) {
  const send = (type, more) =>
    page.session.call('Input.dispatchKeyEvent', { type, ...chord, ...more });
  await send('rawKeyDown');
  for (let i = 0; i < repeats; i += 1) await send('rawKeyDown', { autoRepeat: true });
  await send('keyUp');
}

async function go({ page }, hash) {
  await page.evaluate(`void (location.hash=${JSON.stringify(hash)})`);
}

const ready = (s) => s.mic && !s.mic.disabled;

/** One microphone button at both widths, and no engine buttons. */
async function composer({ page, drive }) {
  const { mic, voiceButtons, pills } = await drive.reach(ready, 'the microphone', 60_000);
  assert.deepEqual([voiceButtons, pills], [1, []]);
  assert.deepEqual([mic.text, mic.icons, mic.label], ['', 1, 'Voice dictation']);
  assert.equal(mic.tooltip, 'Voice dictation: Gateway (⌥⌘V)');
  await drive.shot('1-composer');
  await resize(page, 390, 844, true);
  await drive.shot('2-composer-390');
  await resize(page, 1440, 900, false);
  return mic;
}

/** The chord starts and stops a recording from the message, which gets no stray character. */
async function shortcut({ page, drive }) {
  await drive.type(ID('native-message'), 'hello');
  await press(page, VOICE, { repeats: 3 });
  const { mic, draft } = await drive.reach((s) => s.recording, 'a recording');
  assert.deepEqual([mic.pressed, mic.tooltip], ['true', 'Stop recording and transcribe (⌥⌘V)']);
  assert.equal(draft, 'hello', 'the chord types nothing');
  await delay(600);
  const held = await drive.state();
  assert.equal(held.recording, true, 'holding the keys does not stop it');
  assert.equal(held.mic.color, 'rgb(252, 165, 165)', 'Stop is red');
  await drive.shot('3-recording');
  await press(page, VOICE);
  const done = await drive.reach((s) => s.draft !== 'hello' && !s.clips, 'the transcript');
  assert.equal(done.draft, `hello ${SPOKEN}`);
  assert.equal(done.mic.pressed, 'false');
  // From outside the message as well.
  await page.evaluate(
    `(()=>{let a=document.activeElement;while(a?.shadowRoot?.activeElement)a=a.shadowRoot.activeElement;a?.blur();})()`,
  );
  await press(page, VOICE);
  await drive.reach((s) => s.recording, 'a recording from the page');
  await drive.click(ID('native-voice-cancel'));
  await drive.reach((s) => !s.bar && ready(s), 'a cancelled recording');
  return done.draft;
}

/** Microphones get their names when access is given, and the chosen one records. */
async function microphones(context) {
  const { page, drive, grant, chat } = context;
  await grant('prompt');
  await go(context, SETTINGS);
  const before = await drive.reach((s) => s.unnamed, 'unnamed microphones', 30_000);
  assert.deepEqual(before.microphones, ['System default*']);
  assert.deepEqual([before.engines, before.shortcut], [['local', 'gateway'], 'Cmd+Option+V']);
  await grant('granted');
  const named = await drive.reach((s) => s.microphones.length > 1, 'the names');
  assert.equal(named.unnamed, false);
  const wanted = named.microphones.at(-1);
  await drive.click(`ids('cc-voice-microphone').at(-1)`);
  await drive.reach((s) => s.microphones.at(-1) === `${wanted}*`, 'the choice');
  assert.equal((await drive.state()).engineRows, 1, 'the engines stay side by side');
  await drive.shot('4-settings');
  await resize(page, 390, 844, true);
  await drive.read(`${ID('cc-voice-microphones')}.scrollIntoView({block:'center'})`);
  await drive.shot('5-settings-390');
  await resize(page, 1440, 900, false);
  await page.evaluate(`void (()=>{const m=navigator.mediaDevices,open=m.getUserMedia.bind(m);window.opened=[];
    m.getUserMedia=async(c)=>{const asked=c.audio.deviceId?.exact??null;
      try{const s=await open(c);window.opened.push({asked,got:s.getAudioTracks()[0].label});return s;}
      catch(e){window.opened.push({asked,error:e.name});throw e;}};})()`);
  const record = async () => {
    await page.evaluate('void (window.opened.length=0)');
    await drive.reach(ready, 'the microphone', 30_000);
    await press(page, VOICE);
    await drive.reach((s) => s.recording, 'a recording');
    await drive.click(ID('native-voice-cancel'));
    await drive.reach((s) => !s.bar, 'a cancelled recording');
    return page.evaluate('window.opened');
  };
  await go(context, chat);
  const chosen = await record();
  assert.equal(chosen.length, 1);
  assert.equal(chosen[0].got, wanted);
  // The id of a microphone that is no longer connected: Chrome itself refuses it.
  await page.evaluate(`localStorage.setItem('farmslot.cc.voiceMicrophone','${'0'.repeat(64)}')`);
  const fallback = await record();
  assert.deepEqual(
    fallback.map(({ asked, error }) => [asked !== null, error]),
    [
      [true, 'OverconstrainedError'],
      [false, undefined],
    ],
  );
  await go(context, SETTINGS);
  await drive.reach(
    (s) => s.microphones.at(-1) === 'Chosen microphone (not connected)*',
    'the missing microphone',
  );
  await drive.click(`ids('cc-voice-microphone')[0]`);
  await drive.reach((s) => s.microphones[0] === 'System default*', 'the default again');
  return { named: named.microphones, chosen, fallback };
}

/** Settings names the microphone that really opens, tells sound from silence and plays a clip. */
async function microphoneTest(context) {
  const { page, drive, chat } = context;
  const TEST = ID('cc-microphone-test');
  await page.evaluate(WATCH_OPEN);
  hear(0.5);
  await go(context, SETTINGS);
  await drive.reach((s) => s.test.button === 'Test microphone', 'the test', 30_000);
  await drive.click(TEST);
  const heard = (await drive.reach((s) => s.test.signal === 'heard' && s.test.level > 0.5, 'sound'))
    .test;
  const label = await page.evaluate('window.tracks[0].label');
  assert.equal(heard.input, `Active input: ${label}`);
  const levels = new Set();
  await until(async () => levels.add((await drive.state()).test.level).size > 3, 'a moving level');
  await drive.click(ID('cc-microphone-test-record'));
  await drive.reach((s) => s.test.record === 'Finish test clip', 'a test clip');
  await delay(1_000);
  await drive.click(ID('cc-microphone-test-record'));
  await drive.reach((s) => s.test.play === 'Play test clip', 'the finished clip');
  await drive.shot('9-test-heard');
  await drive.click(ID('cc-microphone-test-play'));
  await drive.reach((s) => s.test.play === 'Pause test clip', 'playback');
  await until(() => page.evaluate('window.played.length===1'), 'the end of the clip');
  await drive.click(TEST);
  const stopped = (await drive.reach((s) => s.test.button === 'Test microphone', 'the end')).test;
  assert.deepEqual([stopped.level, stopped.play], [null, 'Play test clip']);
  await released(page, 1, 'Stop');

  // Quieter than speech, and not silent, also after Chrome's automatic gain.
  hear(0.001);
  await drive.click(TEST);
  const faint = (await drive.reach((s) => s.test.signal === 'faint', 'faint sound', 6_000)).test;
  await drive.click(TEST);
  await released(page, 2, 'faint sound');

  hear(0);
  await resize(page, 390, 844, true);
  await drive.click(TEST);
  const waiting = (await drive.reach((s) => s.test.signal, 'a silent microphone')).test;
  assert.equal(waiting.signal, 'waiting');
  const since = Date.now();
  const flat = (await drive.reach((s) => s.test.signal === 'flat', 'silence', 6_000)).test;
  const flatAfterMs = Date.now() - since;
  assert.ok(flatAfterMs > 1_500 && flatAfterMs < 4_000, `silence after ${flatAfterMs} ms`);
  assert.equal(flat.level, 0);
  assert.ok(waiting.below > 0);
  assert.equal(flat.below, waiting.below, 'the advice moves nothing below it');
  assert.match(flat.advice, /muted.*virtual device such as BlackHole/);
  await drive.shot('10-test-silent-390');
  await resize(page, 1440, 900, false);
  await drive.shot('11-test-silent');

  // Another choice ends the test and drops its clip, also one that is still recording.
  const record = () => drive.click(ID('cc-microphone-test-record'));
  await record();
  await drive.reach((s) => s.test.record === 'Finish test clip', 'a test clip');
  await record();
  await drive.reach((s) => s.test.play, 'a clip');
  await drive.click(`ids('cc-voice-microphone')[1]`);
  await drive.reach((s) => s.test.button === 'Test microphone' && !s.test.play, 'the switch');
  await released(page, 3, 'another choice');
  await drive.click(TEST);
  await drive.reach((s) => s.test.record, 'the test again');
  await record();
  await drive.reach((s) => s.test.record === 'Finish test clip', 'a test clip');
  await drive.click(`ids('cc-voice-microphone').at(-1)`);
  await drive.reach((s) => s.test.button === 'Test microphone', 'the switch while recording');
  await released(page, 4, 'another choice while recording');
  await delay(300);
  assert.equal((await drive.state()).test.play, '', 'no clip of the other microphone');
  await drive.click(TEST);
  const chosen = await drive.reach((s) => s.test.input, 'the chosen microphone');
  assert.equal(chosen.test.input, `Active input: ${chosen.microphones.at(-1).replace(/\*$/, '')}`);
  await go(context, chat);
  await drive.reach(ready, 'the chat', 30_000);
  await released(page, 5, 'leaving Settings');
  // A chat can show these settings in a panel that collapses, which would hide an open microphone.
  await page.evaluate(
    `void (window.inChat=document.body.appendChild(Object.assign(document.createElement('dispatch-preferences-section'),{composerOnly:true})))`,
  );
  const inChat = await drive.reach((s) => s.microphones.length, 'the settings in a chat');
  assert.equal(await page.evaluate(`Boolean(customElements.get('microphone-test'))`), true);
  assert.equal(inChat.test.button, '', 'no test in a chat');
  await page.evaluate('window.inChat.remove()');
  await go(context, SETTINGS);
  await drive.click(`ids('cc-voice-microphone')[0]`);
  return {
    ...{ heard: heard.input, levels: levels.size, faint: faint.advice },
    ...{ flat: flat.advice, flatAfterMs, chosen: chosen.test.input },
  };
}

/** A silent recording names its microphone, and leads to the Settings that can test it. */
async function silentClip(context) {
  const { page, drive, chat } = context;
  hear(0);
  spoken = '';
  await go(context, chat);
  await drive.reach(ready, 'the microphone', 30_000);
  await drive.click(MIC);
  await drive.reach((s) => s.recording, 'a recording');
  await delay(600);
  await drive.click(ID('native-voice-stop'));
  const { failure } = await drive.reach((s) => s.failure.settings, 'the failed recording');
  const label = await page.evaluate('window.tracks.at(-1).label');
  assert.ok(label);
  assert.deepEqual(failure, {
    stage: 'No speech detected.',
    microphone: `Recorded with: ${label}`,
    settings: true,
  });
  await drive.shot('12-silent-clip');
  await resize(page, 390, 844, true);
  await drive.shot('13-silent-clip-390');
  await drive.click(ID('voice-clip-microphone-settings'));
  const { hash } = await drive.reach(
    (s) => s.test.button === 'Test microphone',
    'the test',
    30_000,
  );
  assert.equal(hash, SETTINGS);
  await drive.shot('14-settings-from-clip-390');
  await resize(page, 1440, 900, false);
  await go(context, chat);
  // It is kept for the user, with its microphone, until they discard it.
  await drive.reach((s) => s.failure.microphone === failure.microphone, 'the clip again', 30_000);
  await drive.click(ID('voice-clip-discard'));
  await drive.reach((s) => !s.clips, 'a discarded clip');
  hear(0.5);
  spoken = SPOKEN;
  return { ...failure, hash };
}

/** Rebound in Settings with real keys: the new chord records and the old one does not. */
async function rebind(context) {
  const { page, drive, chat } = context;
  await drive.click(`all.find(e=>e.tagName==='A'&&text(e)==='Change it in Keyboard Shortcuts')`);
  await drive.reach((s) => s.keys === 'Cmd+Option+V', 'the listed shortcut');
  await drive.click(ID('shortcut-record-chat.voiceRecord'));
  await press(page, REBOUND);
  const { keys } = await drive.reach((s) => s.keys !== 'Cmd+Option+V', 'the new shortcut');
  assert.equal(keys, 'Cmd+Shift+E');
  await drive.shot('6-shortcuts');
  await go(context, chat);
  const { mic } = await drive.reach(ready, 'the microphone', 30_000);
  assert.match(mic.tooltip, /\(⇧⌘E\)$/);
  await press(page, VOICE);
  await delay(300);
  assert.equal((await drive.state()).recording, false, 'the old chord does nothing');
  await press(page, REBOUND);
  await drive.reach((s) => s.recording, 'a recording');
  await drive.click(ID('native-voice-cancel'));
  await drive.reach((s) => !s.bar, 'a cancelled recording');
  return keys;
}

/** Behind a dialog nothing starts. Without the gateway the chord still stops, and keeps the clip. */
async function interrupted({ page, drive }) {
  await drive.click(`named('BUTTON','Session details')`);
  await drive.reach((s) => s.dialog, 'the dialog');
  await press(page, REBOUND);
  await delay(300);
  assert.equal((await drive.state()).recording, false, 'nothing records behind a dialog');
  await page.session.call('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
  });
  await page.session.call('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
  });
  await drive.reach((s) => !s.dialog, 'the closed dialog');
  await press(page, REBOUND);
  await drive.reach((s) => s.recording, 'a recording');
  await stopGateway();
  await delay(1_000);
  await press(page, REBOUND);
  const { clipButtons, recording } = await drive.reach(
    (s) => s.clipButtons.includes('Play') && !s.recording,
    'the kept recording',
  );
  assert.equal(recording, false);
  await drive.shot('8-kept-offline');
  return clipButtons;
}

/** On device was chosen and cannot run: the button says so and never uses the gateway. */
async function unavailable(context) {
  const { page, drive } = context;
  const script = await page.session.call('Page.addScriptToEvaluateOnNewDocument', {
    source: `delete window.DecompressionStream;localStorage.setItem('farmslot.cc.voiceEngine','local')`,
  });
  await page.evaluate('window.proofOld=true');
  await page.session.call('Page.reload');
  await until(() => page.evaluate('!window.proofOld').catch(() => false), 'a new page');
  await drive.reach(ready, 'the microphone', 60_000);
  await drive.click(MIC);
  const { bar, recording } = await drive.reach((s) => s.bar, 'the reason');
  assert.match(bar, /does not run here.*Open Settings/);
  assert.equal(recording, false);
  await drive.shot('7-engine-unavailable');
  await drive.click(ID('native-voice-engine-settings'));
  await drive.click(ID('cc-voice-engine-gateway'));
  await page.session.call('Page.removeScriptToEvaluateOnNewDocument', script);
  await go(context, context.chat);
  await drive.reach((s) => ready(s) && !s.bar, 'the microphone', 30_000);
  return bar;
}

async function prove({ create, page, drive }) {
  const { session } = await until(() => create({}), 'a chat session', 60_000);
  const version = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json();
  const browser = await CdpSession.connect(version.webSocketDebuggerUrl);
  const { targetInfo } = await page.session.call('Target.getTargetInfo');
  const grant = (setting) =>
    browser.call('Browser.setPermission', {
      origin: ui,
      permission: { name: 'microphone' },
      setting,
      browserContextId: targetInfo.browserContextId,
    });
  const chat = `#native?sessionId=${session.id}&executionNodeId=${session.executionNodeId}`;
  const context = { page, drive, grant, chat, hear, spoken: SPOKEN };
  const results = {};
  try {
    await page.session.call('Page.enable');
    await grant('granted');
    await resize(page, 1440, 900, false);
    await go(context, chat);
    const settings = [microphones, microphoneTest, rebind];
    const recordings = [waveform, silentClip, unavailable, staleBuild, interrupted];
    for (const step of [composer, shortcut, ...settings, ...recordings]) {
      results[step.name] = await step(context);
      log(step.name, JSON.stringify(results[step.name]));
    }
    return results;
  } finally {
    browser.close();
  }
}

hear(0.5);
await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
Object.assign(env, {
  FARMSLOT_VOICE_STT_ENABLED: '1',
  FARMSLOT_VOICE_STT_URL: `http://127.0.0.1:${provider.address().port}`,
  FARMSLOT_VOICE_STT_MODEL: 'proof-transcribe',
});
const chrome = spawn(
  process.env.FARMSLOT_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  [
    '--headless=new',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--use-fake-device-for-media-stream',
    `--use-file-for-fake-audio-capture=${heardFile}`,
    // The sandboxed audio service could not read that file.
    '--disable-features=AudioServiceSandbox',
    'about:blank',
  ],
  { stdio: 'ignore' },
);
try {
  const up = () =>
    fetch(`http://127.0.0.1:${cdpPort}/json/version`).then(
      (response) => response.ok,
      () => false,
    );
  await until(up, 'Chrome');
  await runProof('apps/command-center/scripts/launch-memory-proof-seed.mts', STATE, prove, {
    built: true,
  });
} finally {
  provider.close();
  const exited = new Promise((resolve) => chrome.once('exit', resolve));
  chrome.kill('SIGTERM');
  await exited;
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
