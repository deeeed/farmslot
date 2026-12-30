// Voice in the chat composer: one microphone button, a shortcut that works while typing, and the
// microphone chosen in Settings. End to end: a private gateway with a speech service, the built UI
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
    clipButtons:ids('voice-clip').flatMap(c=>[...c.querySelectorAll('button')].filter(shown).map(text)),
    dialog:all.some(e=>e.matches('[aria-modal="true"],dialog[open]')&&shown(e)),
    engines:['local','gateway'].filter(e=>id('cc-voice-engine-'+e)),
    engineRows:new Set(['local','gateway'].map(e=>id('cc-voice-engine-'+e)?.getBoundingClientRect().top)).size,
    microphones:ids('cc-voice-microphone').map(e=>text(e)+(e.getAttribute('aria-pressed')==='true'?'*':'')),
    unnamed:Boolean(id('cc-voice-microphone-names')),
    shortcut:text(id('cc-voice-shortcut')),
    keys:keys?text(keys):null,
  };`;

/** The gateway's speech service, as an OpenAI-compatible server. */
const provider = createServer((request, response) => {
  request.resume().on('end', () => {
    response.setHeader('Content-Type', 'text/event-stream');
    response.end(`data: ${JSON.stringify({ type: 'transcript.text.done', text: SPOKEN })}\n\n`);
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
  const context = { page, drive, grant, chat };
  const results = {};
  try {
    await page.session.call('Page.enable');
    await grant('granted');
    await resize(page, 1440, 900, false);
    await go(context, chat);
    for (const step of [composer, shortcut, microphones, rebind, unavailable, interrupted]) {
      results[step.name] = await step(context);
      log(step.name, JSON.stringify(results[step.name]));
    }
    return results;
  } finally {
    browser.close();
  }
}

const profile = mkdtempSync(path.join(tmpdir(), 'voice-composer-chrome-'));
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
