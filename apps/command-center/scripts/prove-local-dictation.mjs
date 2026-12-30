// Dictation without a gateway speech service: the English TinyASR model is downloaded, checked and
// kept by the browser, and the composer gets the words spoken into Chrome's fake microphone. Then
// the same gateway gets a speech service, and both engines work side by side.
// End to end: a private gateway serving the built UI with its own headers, and a headless Chrome
// this script starts, which cannot reach the engine's default CDN. Needs the network for the model.
// Run: node scripts/build-ui-atomic.mjs, then
//   node --import tsx apps/command-center/scripts/prove-local-dictation.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results. DICTATION_LONG_WAV measures the speed and
// the memory on a longer clip, and cancels one half way.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const cdpPort = Number((process.env.FARMSLOT_CDP_PORT ??= '9391'));
const longWav = process.env.DICTATION_LONG_WAV;
const here = import.meta.dirname;
const clip = path.join(here, '../ui/src/assets/voice-test.wav');
/** Said twice, so the text cannot come from the clip that Settings tests with. */
const HEARD = /please report current status\W+please report current status/i;
const FROM_GATEWAY = 'The gateway wrote this.';

const { CdpSession, CdpWebPage } =
  await import('../../../packages/recipe-runner/src/runtime/cdp.ts');
const { driver, env, inPage, log, resize, runProof, startGateway, stopGateway, until, url } =
  await import('./lib/sessions-proof-stack.mjs');
const origin = url.replace('ws:', 'http:');

const profile = mkdtempSync(path.join(tmpdir(), 'dictation-chrome-'));
const microphone = path.join(profile, 'microphone.wav');
const wav = readFileSync(clip);
const data = wav.indexOf('data');
const speech = wav.subarray(data + 8);
const header = Buffer.from(wav.subarray(0, data + 8));
header.writeUInt32LE(speech.length * 2, data + 4);
header.writeUInt32LE(header.length + speech.length * 2 - 8, 4);
writeFileSync(microphone, Buffer.concat([header, speech, speech]));
const chrome = spawn(
  process.env.FARMSLOT_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  [
    '--headless=new',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--use-fake-device-for-media-stream',
    // Plays once from the start for every recording, then silence.
    `--use-file-for-fake-audio-capture=${microphone}%noloop`,
    // Chrome's sandboxed audio process cannot read that file and would record silence.
    '--disable-features=AudioServiceSandbox,AudioServiceOutOfProcess',
    '--host-resolver-rules=MAP cdn.jsdelivr.net ~NOTFOUND',
    'about:blank',
  ],
  { stdio: 'ignore' },
);

/** The gateway's speech service, as an OpenAI-compatible server. */
const provider = createServer((request, response) => {
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', () => {
    provider.received = Buffer.concat(chunks).length;
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ text: FROM_GATEWAY }));
  });
});
await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));

async function openPage() {
  const version = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json();
  const browser = await CdpSession.connect(version.webSocketDebuggerUrl);
  const { targetId } = await browser.call('Target.createTarget', { url: 'about:blank' });
  const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
  const page = await CdpWebPage.connectToTarget(targets.find((target) => target.id === targetId));
  const errors = [];
  const downloads = [];
  const uploads = [];
  for (const domain of ['Runtime', 'Log', 'Network', 'Page'])
    await page.session.call(`${domain}.enable`);
  await page.session.call('Emulation.setFocusEmulationEnabled', { enabled: true });
  page.session.on('Runtime.exceptionThrown', (event) =>
    errors.push(event.exceptionDetails?.exception?.description ?? event.exceptionDetails?.text),
  );
  page.session.on('Runtime.consoleAPICalled', (event) => {
    if (event.type === 'error')
      errors.push(event.args.map((a) => a.value ?? a.description).join(' '));
  });
  page.session.on('Log.entryAdded', ({ entry }) => {
    if (entry.level === 'error') errors.push(`${entry.text} ${entry.url ?? ''}`);
  });
  page.session.on('Network.requestWillBeSent', ({ request }) => {
    if (request.url.includes('huggingface.co')) downloads.push(request.url);
    if (request.url.includes('/api/voice/')) uploads.push(request.url);
  });
  return { browser, page, errors, downloads, uploads, drive: driver(page, STATE) };
}

const STATE = `const composer=id('native-message');
  return {
    mic:id('native-voice-dictate')?.textContent.trim()??null,
    micDisabled:Boolean(id('native-voice-dictate')?.disabled),
    bar:text(id('native-voice-bar')),
    recording:Boolean(id('native-voice-stop')),
    draft:composer?(composer.value??composer.textContent):null,
    engines:all.filter(e=>e.dataset?.choiceValue&&e.dataset.testid?.startsWith('native-voice-dictate-engine')&&shown(e))
      .map(e=>e.dataset.choiceValue+(e.getAttribute('aria-pressed')==='true'?'*':'')),
    model:id('local-voice-ready')?'ready':id('local-voice-progress')?'downloading':id('local-voice-download')?'missing':null,
    received:id('local-voice-progress')?.value??null,
    modelError:text(id('local-voice-error')),
    test:text(id('local-voice-test-result')),
  };`;
const ID = (name) => `id('${name}')`;
const MIC = ID('native-voice-dictate');

const grant = (browser, setting) =>
  browser.call('Browser.setPermission', { origin, permission: { name: 'microphone' }, setting });

const cached = (page) =>
  page.evaluate(`(async()=>{const found={};for(const name of await caches.keys())
    found[name]=(await (await caches.open(name)).keys()).map(r=>r.url.split('/').slice(-2).join('/'));
    return found;})()`);

/** Presses on an element the moment it exists: a transcription can end within half a second. */
async function press(page, name) {
  const point = await until(
    () =>
      page.evaluate(
        inPage(`const e=${ID(name)};if(!e)return null;const b=e.getBoundingClientRect();
          return {x:b.left+b.width/2,y:b.top+b.height/2};`),
      ),
    name,
  );
  for (const type of ['mousePressed', 'mouseReleased'])
    await page.session.call('Input.dispatchMouseEvent', {
      type,
      ...point,
      button: 'left',
      clickCount: 1,
    });
}

/** Speaks the clip into the composer and returns once the recording holds all of it. */
async function speak({ drive }) {
  await drive.click(MIC);
  await drive.reach((s) => s.recording, 'recording');
  await delay(4_300);
}

async function dictate(context, wanted) {
  const before = (await context.drive.state()).draft;
  await speak(context);
  const since = Date.now();
  await press(context.page, 'native-voice-stop');
  const { draft } = await context.drive.reach(
    (s) => s.draft !== before && !s.bar,
    'the transcript',
  );
  assert.match(draft.slice(before.length), wanted);
  return { draft, stopToTextMs: Date.now() - since };
}

async function reload({ page }) {
  await page.evaluate('window.proofOld=true');
  await page.session.call('Page.reload');
  await until(
    () =>
      page.evaluate("!window.proofOld&&!!document.querySelector('.fa-main')").catch(() => false),
    'a new page',
    60_000,
  );
}

/** Answers the model's address instead of Hugging Face. */
async function withFakeDownload({ page }, reply, work) {
  await page.session.call('Fetch.enable', { patterns: [{ urlPattern: '*huggingface.co*' }] });
  const stop = page.session.on('Fetch.requestPaused', ({ requestId }) => {
    void page.session.call('Fetch.fulfillRequest', {
      requestId,
      responseHeaders: [{ name: 'Access-Control-Allow-Origin', value: '*' }],
      ...reply,
    });
  });
  try {
    return await work();
  } finally {
    stop();
    await page.session.call('Fetch.disable');
  }
}

async function refusedDownloads(context) {
  const { drive, errors } = context;
  await drive.click(MIC);
  await drive.reach((s) => s.model === 'missing', 'the model request');
  await drive.shot('1-model-needed');
  const wrong = { responseCode: 200, body: Buffer.alloc(33_400_935).toString('base64') };
  const pin = await withFakeDownload(context, wrong, async () => {
    await drive.click(ID('local-voice-download'));
    return drive.reach((s) => s.modelError, 'a refused model', 60_000);
  });
  assert.match(pin.modelError, /does not match its pinned SHA-256/);
  const down = await withFakeDownload(context, { responseCode: 503 }, async () => {
    await drive.click(ID('local-voice-download'));
    return drive.reach((s) => /HTTP 503/.test(s.modelError), 'a failed download');
  });
  assert.deepEqual((await cached(context.page))['farmslot-voice-model'] ?? [], []);
  // Chrome itself logs the 503 this step sent; nothing else may be logged.
  assert.ok(errors.length === 1 && /503/.test(errors[0]), errors.join('\n'));
  errors.length = 0;
  return { pin: pin.modelError, http: down.modelError };
}

async function download({ page, drive, downloads }) {
  downloads.length = 0;
  await drive.click(ID('local-voice-download'));
  await drive.reach((s) => s.received > 0 || s.model === 'ready', 'progress', 60_000);
  await drive.shot('2-downloading');
  const since = Date.now();
  await drive.reach((s) => s.model === 'ready', 'the model', 180_000);
  await drive.shot('3-model-ready');
  const files = (await cached(page))['farmslot-voice-model'];
  assert.deepEqual(files, ['models/en-ru-uk.tzf.gz', 'models/silero_vad.onnx.gz']);
  return { ms: Date.now() - since, files };
}

async function cancelAndErrors(context) {
  const { browser, page, drive } = context;
  const before = (await drive.state()).draft;
  await speak(context);
  await press(page, 'native-voice-cancel');
  await drive.reach((s) => !s.bar && s.mic === 'Mic', 'a cancelled recording');
  await speak(context);
  await press(page, 'native-voice-stop');
  await drive.reach((s) => /Transcribing/.test(s.bar), 'transcribing');
  await press(page, 'native-voice-cancel');
  await drive.reach((s) => !s.bar && s.mic === 'Mic', 'a cancelled transcription');
  await delay(1_500);
  assert.equal((await drive.state()).draft, before, 'a cancelled dictation writes nothing');
  await grant(browser, 'denied');
  await drive.click(MIC);
  const denied = await drive.reach((s) => /denied/.test(s.bar), 'a refused microphone');
  await drive.shot('5-denied');
  const heldMb = await modelIsReleased(context, 'after a refused microphone');
  await drive.click(ID('native-voice-dismiss'));
  await grant(browser, 'granted');
  return { denied: denied.bar, heldMb };
}

/** The bytes of the model that the page still holds: far less than its 35 MB once it is done. */
async function modelIsReleased({ page }, when) {
  await page.session.call('HeapProfiler.collectGarbage');
  const { backingStorageSize } = await page.session.call('Runtime.getHeapUsage');
  assert.ok(backingStorageSize < 25e6, `${when}, ${backingStorageSize} bytes are still held`);
  return Math.round(backingStorageSize / 1e6);
}

/** Works with a second tab of the same browser, which shares the storage and the locks. */
async function withOtherTab({ browser }, work) {
  const { targetId } = await browser.call('Target.createTarget', { url: `${origin}/health` });
  const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
  const other = await CdpWebPage.connectToTarget(targets.find((target) => target.id === targetId));
  try {
    await until(
      () => other.evaluate('location.pathname==="/health"').catch(() => false),
      'the other tab',
    );
    return await work(other);
  } finally {
    other.session.close();
    await browser.call('Target.closeTarget', { targetId });
  }
}

const MODEL = 'farmslot-voice-model';

/** Another tab holds the lock when this one has downloaded the model and wants to save it. */
async function heldDownload({ drive }, other) {
  await drive.click(ID('local-voice-download'));
  await drive.reach((s) => s.received > 0, 'progress');
  await other.evaluate(
    `void navigator.locks.request('${MODEL}',()=>new Promise(r=>window.free=r))`,
  );
  await drive.reach((s) => s.received === 35_337_796, 'a download that waits', 180_000);
}

async function modelInOtherTabs(context, other) {
  const { page, drive } = context;
  const before = (await drive.state()).draft;
  await other.evaluate(`(async()=>{const c=await caches.open('${MODEL}');
      window.copy=await Promise.all((await c.keys()).map(async k=>[k.url,await (await c.match(k)).blob()]));return true;})()`);
  await speak(context);
  const deleted = `navigator.locks.request('${MODEL}',()=>caches.delete('${MODEL}'))`;
  assert.equal(await other.evaluate(deleted), true);
  await press(page, 'native-voice-stop');
  const kept = await drive.reach((s) => s.draft !== before && !s.bar, 'the held recording');
  assert.match(kept.draft.slice(before.length), HEARD);
  await drive.click(MIC);
  await drive.reach((s) => s.model === 'missing', 'the model request again');
  await heldDownload(context, other);
  await drive.click(ID('local-voice-download-cancel'));
  await drive.reach((s) => s.model === 'missing', 'a stopped download');
  await other.evaluate('window.free()');
  await delay(1_000);
  assert.equal((await drive.state()).model, 'missing', 'a stopped download stays stopped');
  assert.deepEqual((await cached(page))[MODEL] ?? [], []);
  // The other tab saves the model first, and this one has no room for a second copy.
  await heldDownload(context, other);
  await page.evaluate(
    "Cache.prototype.put=async()=>{throw new DOMException('full','QuotaExceededError')}",
  );
  await other.evaluate(`(async()=>{const c=await caches.open('${MODEL}');
      for(const [url,blob] of window.copy)await c.put(url,new Response(blob));window.free();return true;})()`);
  await drive.reach((s) => s.model === 'ready', 'the model of the other tab');
  assert.equal((await cached(page))[MODEL].length, 2, 'the other copy is kept');
  await reload(context); // Brings the real put() back.
  await drive.reach((s) => s.mic && !s.micDisabled, 'the Mic button', 60_000);
  await drive.click(MIC);
  await drive.reach((s) => s.recording, 'recording');
  await press(page, 'native-voice-cancel');
  await drive.reach((s) => !s.bar && s.mic === 'Mic', 'a cancelled recording');
  // Damage the saved model: it is refused and removed, not loaded.
  await other.evaluate(`(async()=>{const c=await caches.open('${MODEL}');
      const [k]=await c.keys();await c.put(k,new Response(new Uint8Array(33400935)));return true;})()`);
  await drive.click(MIC);
  const damaged = await drive.reach((s) => s.modelError, 'a damaged model');
  assert.match(damaged.modelError, /damaged/);
  await drive.click(ID('local-voice-download'));
  await drive.reach((s) => s.model === 'ready', 'the repaired model', 180_000);
  await drive.click(ID('native-voice-model-close'));
  return { deletedWhileRecording: 'kept', damaged: damaged.modelError };
}

/** On device is chosen in another tab while this one is about to use, or uses, the gateway. */
async function choiceInOtherTab(context, other) {
  const { page, drive, uploads } = context;
  const choose = (id) => other.evaluate(`localStorage.setItem('farmslot.cc.voiceEngine','${id}')`);
  const chosen = (id) => drive.reach((s) => s.engines.includes(`${id}*`), `${id} chosen`);
  const stopped = async (when) => {
    const { bar } = await drive.reach((s) => /On device was chosen/.test(s.bar), when);
    await delay(500);
    assert.equal((await drive.state()).recording, false, when);
    assert.deepEqual(uploads, [], `${when}: nothing is sent`);
    await drive.click(ID('native-voice-dismiss'));
    await chosen('local');
    await choose('gateway');
    await chosen('gateway');
    return bar;
  };
  uploads.length = 0;
  await page.evaluate(`void (()=>{const media=navigator.mediaDevices,open=media.getUserMedia.bind(media);
    window.realOpen=open;media.getUserMedia=async(c)=>{await new Promise(r=>window.allow=r);return open(c);};
  })()`);
  await drive.click(MIC);
  await until(() => page.evaluate('!!window.allow'), 'the permission request');
  await choose('local');
  await drive.reach((s) => /On device was chosen/.test(s.bar), 'a stopped request');
  await page.evaluate('void window.allow()');
  const message = await stopped('waiting for permission');
  await page.evaluate('void (navigator.mediaDevices.getUserMedia=window.realOpen)');
  await speak(context);
  await choose('local');
  await stopped('recording');
  // The event of the other tab can arrive late, so Stop and Mic look at the choice themselves.
  await speak(context);
  await page.evaluate('void (window.deaf=true)');
  await choose('local');
  await press(page, 'native-voice-stop');
  await drive.reach((s) => /On device was chosen/.test(s.bar), 'a recording that is not sent');
  await page.evaluate('void (window.deaf=false)');
  await stopped('before the event');
  await page.evaluate('void (window.deaf=true)');
  await choose('local');
  await chosen('gateway');
  await drive.click(MIC);
  const { bar } = await chosen('local');
  assert.equal(bar || null, null, 'Mic only shows the new choice');
  await page.evaluate('void (window.deaf=false)');
  assert.deepEqual(uploads, [], 'nothing is sent');
  return message;
}

/** Calls the page's own engine module on a long clip. */
async function longClip({ browser, page }) {
  if (!longWav) return null;
  const { processInfo } = await browser.call('SystemInfo.getProcessInfo');
  const pids = processInfo.filter(({ type }) => type === 'renderer').map(({ id }) => id);
  const rss = () =>
    Math.max(
      ...execFileSync('ps', ['-o', 'rss=', '-p', pids.join(',')], { encoding: 'utf8' })
        .trim()
        .split('\n')
        .map((kb) => Number(kb) / 1024),
    );
  const idleMb = Math.round(rss());
  let peakMb = 0;
  const sampler = setInterval(() => (peakMb = Math.max(peakMb, Math.round(rss()))), 50);
  await page.evaluate(`void (window.longClip=(async()=>{
    const name=performance.getEntriesByType('resource').map(e=>e.name).find(n=>/tinyasr-runtime-.*js$/.test(n));
    const engine=Object.values(await import(name)).find(v=>typeof v==='function');
    const cache=await caches.open('farmslot-voice-model');
    const [model,vad]=await Promise.all((await cache.keys()).map(async k=>new Uint8Array(await (await cache.match(k)).arrayBuffer())));
    const wav=new Blob([Uint8Array.from(atob(${JSON.stringify(readFileSync(longWav).toString('base64'))}),c=>c.charCodeAt(0))]);
    const result=await engine({model,vad},wav);
    const abort=new AbortController();
    setTimeout(()=>abort.abort(),result.loadMs+result.processingMs/3);
    const since=performance.now();
    const cancelled=await engine({model,vad},wav,abort.signal).then(()=>'finished',e=>e.message);
    return {...result,cancelled,cancelledAfterMs:performance.now()-since};
  })().then(r=>window.longResult=r,e=>window.longResult={error:String(e)}))`);
  const result = await until(() => page.evaluate('window.longResult'), 'the long clip', 90_000);
  clearInterval(sampler);
  assert.match(result.cancelled ?? result.error, /cancelled/);
  assert.ok(result.cancelledAfterMs < result.loadMs + result.processingMs, 'it stopped early');
  return { ...result, rtf: result.processingMs / result.audioMs, idleMb, peakMb };
}

async function gatewaySpeech(context) {
  const { page, drive, chat } = context;
  await stopGateway();
  Object.assign(env, {
    FARMSLOT_VOICE_STT_ENABLED: '1',
    FARMSLOT_VOICE_STT_URL: `http://127.0.0.1:${provider.address().port}`,
  });
  await startGateway();
  context.errors.length = 0; // The page's socket failed while the gateway was away.
  // Listeners on the window run in order, so this one can hold back an event from the app.
  await page.session.call('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.addEventListener('storage',e=>{if(window.deaf)e.stopImmediatePropagation();})`,
  });
  await reload(context);
  await drive.reach((s) => s.engines.length === 2 && !s.micDisabled, 'both engines', 60_000);
  assert.deepEqual((await drive.state()).engines, ['local', 'gateway*'], 'the gateway stays first');
  const gateway = await dictate(context, /The gateway wrote this\./);
  assert.ok(provider.received > 1_000, 'the gateway sent the recording on');
  await drive.shot('6-both-engines');
  await page.evaluate("localStorage.setItem('farmslot.cc.voiceEngine','gateway')");
  const switched = await withOtherTab(context, (other) => choiceInOtherTab(context, other));
  // On device was chosen but does not run here any more: nothing may go to the gateway unasked.
  const without = await page.session.call('Page.addScriptToEvaluateOnNewDocument', {
    source: `delete window.DecompressionStream;localStorage.setItem('farmslot.cc.voiceEngine','local')`,
  });
  await reload(context);
  const stuck = await drive.reach((s) => s.engines.length === 2, 'a choice to make', 60_000);
  assert.deepEqual([stuck.mic, stuck.engines], [null, ['local*', 'gateway']]);
  await page.session.call('Page.removeScriptToEvaluateOnNewDocument', without);
  await page.evaluate("localStorage.removeItem('farmslot.cc.voiceEngine')");
  await reload(context);
  await drive.reach((s) => s.engines[1] === 'gateway*' && !s.micDisabled, 'both engines', 60_000);
  await drive.click(ID('native-voice-dictate-engine-local'));
  await drive.reach((s) => s.engines[0] === 'local*', 'the on-device engine');
  await reload(context);
  await drive.reach((s) => s.engines[0] === 'local*' && !s.micDisabled, 'the kept choice', 60_000);
  context.uploads.length = 0;
  const local = await dictate(context, HEARD);
  assert.deepEqual(context.uploads, [], 'on-device audio is not sent');
  await resize(page, 390, 844, true);
  await drive.shot('7-both-engines-390');
  await resize(page, 1440, 900, false);
  await page.evaluate(`void (location.hash='#config/settings?section=chat-composer')`);
  await drive.click(ID('cc-voice-engine-gateway'));
  await page.evaluate(`void (location.hash=${JSON.stringify(chat)})`);
  await drive.reach((s) => s.engines[1] === 'gateway*', 'the choice made in Settings', 30_000);
  return { gateway: gateway.draft, local: local.draft, switched };
}

async function settings({ page, drive }) {
  await page.evaluate(`void (location.hash='#config/settings?section=chat-composer')`);
  await drive.click(ID('local-voice-test'));
  const { test } = await drive.reach((s) => s.test, 'the test result', 30_000);
  assert.match(test, /^Works\./);
  await drive.shot('8-settings');
  await resize(page, 390, 844, true);
  await drive.shot('9-settings-390');
  await resize(page, 1440, 900, false);
  await drive.click(ID('local-voice-delete'));
  await drive.reach((s) => s.model === 'missing', 'the deleted model');
  assert.equal((await cached(page))['farmslot-voice-model'], undefined);
  return { test };
}

async function prove({ create, token }) {
  const { session } = await until(() => create({}), 'a chat session', 60_000);
  const context = await openPage();
  const { browser, page, errors, downloads, drive } = context;
  context.chat = `#native?sessionId=${session.id}&executionNodeId=${session.executionNodeId}`;
  const step = async (name, work) => {
    const since = Date.now();
    const result = await work(context);
    assert.deepEqual(errors, [], `${name}: no console or page errors`);
    log(name, `${Date.now() - since}ms ${JSON.stringify(result) ?? ''}`);
    return result;
  };
  try {
    await grant(browser, 'granted');
    await resize(page, 1440, 900, false);
    await page.session.call('Page.navigate', { url: `${origin}/${context.chat}` });
    await page.waitForSelector('.auth-secret', { timeoutMs: 60_000 });
    await page.setInput('.auth-secret', token);
    await page.click('.auth-submit');
    await until(() => page.evaluate("!!document.querySelector('.fa-main')"), 'the app', 60_000);
    await drive.click("named('BUTTON','Got it')");
    const first = await drive.reach((s) => s.mic && !s.micDisabled, 'the Mic button', 60_000);
    assert.deepEqual(first.engines, [], 'one engine needs no choice');
    const results = {};
    results.refused = await step('refused downloads', refusedDownloads);
    results.download = await step('download', download);
    results.dictation = await step('dictation', (c) => dictate(c, HEARD));
    await drive.shot('4-transcript');
    downloads.length = 0;
    await page.evaluate("localStorage.setItem('farmslot.cc.shellWorker','on')");
    await reload(context);
    await until(() => page.evaluate('!!navigator.serviceWorker.controller'), 'the shell worker');
    await reload(context);
    await drive.reach((s) => s.mic && !s.micDisabled, 'the Mic button', 60_000);
    results.afterReload = await step('dictation after two reloads', (c) => dictate(c, HEARD));
    results.heldMb = await modelIsReleased(context, 'after a dictation');
    results.caches = Object.fromEntries(
      Object.entries(await cached(page)).map(([name, files]) => [
        name,
        files.filter((file) => /tinyasr|models/.test(file)),
      ]),
    );
    assert.ok(
      Object.entries(results.caches).some(
        ([name, files]) =>
          name.startsWith('farmslot-shell:') && files.some((f) => /^tinyasr-.*\.wasm$/.test(f)),
      ),
      'the shell worker keeps the engine served by the gateway',
    );
    results.errors = await step('cancel and refusals', cancelAndErrors);
    assert.deepEqual(downloads, [], 'a reload does not download the model again');
    results.races = await step('model in other tabs', (c) =>
      withOtherTab(c, (other) => modelInOtherTabs(c, other)),
    );
    results.long = await step('long clip', longClip);
    downloads.length = 0; // The repaired model.
    results.gateway = await step('gateway speech', gatewaySpeech);
    assert.deepEqual(downloads, [], 'the model is never downloaded again');
    results.settings = await step('settings', settings);
    return results;
  } finally {
    page.session.close();
    browser.close();
  }
}

try {
  await until(
    () =>
      fetch(`http://127.0.0.1:${cdpPort}/json/version`).then(
        (response) => response.ok,
        () => false,
      ),
    'Chrome',
  );
  await runProof(path.join(here, 'launch-memory-proof-seed.mts'), 'return {};', prove, {
    built: true,
  });
} finally {
  provider.close();
  const exited = new Promise((resolve) => chrome.once('exit', resolve));
  chrome.kill('SIGTERM');
  await exited;
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
