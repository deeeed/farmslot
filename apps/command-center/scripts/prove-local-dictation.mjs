// Dictation without a gateway speech service: the English TinyASR model is downloaded, checked and
// kept by the browser, and the composer gets the words spoken into Chrome's fake microphone. Then
// the same gateway gets a speech service, and both engines work side by side. A recording that the
// gateway cannot take stays in the composer, and a microphone that does not open says why.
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

const longWav = process.env.DICTATION_LONG_WAV;
const here = import.meta.dirname;
const clip = path.join(here, '../ui/src/assets/voice-test.wav');
const FROM_GATEWAY = 'The gateway wrote this.';
const MODEL = 'gpt-4o-mini-transcribe';

// First: it names the port of Chrome before the stack reads it.
const {
  cached,
  cdpPort,
  dictate,
  HEARD,
  ID,
  MIC,
  modelIsReleased,
  openPage,
  origin,
  press,
  reload,
  speak,
  withOtherTab,
} = await import('./lib/dictation-page.mjs');
const { choiceInOtherTab, modelInOtherTabs } = await import('./lib/dictation-other-tabs.mjs');
const { fullStorage, gatewayDown, insecurePage, refusedMicrophone, uploadProgress } =
  await import('./lib/dictation-recovery.mjs');
const { env, log, resize, runProof, startGateway, stopGateway, until } =
  await import('./lib/sessions-proof-stack.mjs');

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
    '--host-resolver-rules=MAP cdn.jsdelivr.net ~NOTFOUND, MAP farm.test 127.0.0.1',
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
    // As a model that streams does: the words one after another.
    response.setHeader('Content-Type', 'text/event-stream');
    const send = (event) => response.write(`data: ${JSON.stringify(event)}\n\n`);
    void (async () => {
      for (const delta of FROM_GATEWAY.split(/(?= )/)) {
        send({ type: 'transcript.text.delta', delta });
        await delay(150);
      }
      send({ type: 'transcript.text.done', text: FROM_GATEWAY });
      response.end();
    })();
  });
});
await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));

const grant = (browser, setting) =>
  browser.call('Browser.setPermission', { origin, permission: { name: 'microphone' }, setting });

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
  const { page, drive } = context;
  const before = (await drive.state()).draft;
  await speak(context);
  await press(page, 'native-voice-cancel');
  await drive.reach((s) => !s.bar && s.mic === 'Voice', 'a cancelled recording');
  await speak(context);
  await press(page, 'native-voice-stop');
  await drive.reach((s) => s.clips[0]?.stage === 'transcribing', 'transcribing');
  await press(page, 'voice-clip-discard');
  await drive.reach((s) => !s.clips.length && s.mic === 'Voice', 'a discarded transcription');
  await delay(1_500);
  assert.equal((await drive.state()).draft, before, 'a discarded dictation writes nothing');
  const denied = await refusedMicrophone(context, grant);
  return { denied, heldMb: await modelIsReleased(context, 'after a refused microphone') };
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
    FARMSLOT_VOICE_STT_MODEL: MODEL,
    FARMSLOT_GATEWAY_ALLOWED_ORIGINS: origin.replace('127.0.0.1', 'farm.test'),
  });
  await startGateway();
  context.errors.length = 0; // The page's socket failed while the gateway was away.
  // Listeners on the window run in order, so this one can hold back an event from the app.
  await page.session.call('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.addEventListener('storage',e=>{if(window.deaf)e.stopImmediatePropagation();})`,
  });
  await reload(context);
  await drive.reach((s) => s.engine === 'gateway' && !s.micDisabled, 'the gateway first', 60_000);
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
  await drive.reach((s) => s.engine === 'none' && !s.micDisabled, 'no engine to use', 60_000);
  context.uploads.length = 0;
  await drive.click(MIC);
  const stuck = await drive.reach((s) => s.problem, 'the reason');
  assert.deepEqual([stuck.problem, stuck.recording], ['engine-unavailable', false]);
  assert.deepEqual(context.uploads, [], 'nothing is sent unasked');
  await page.session.call('Page.removeScriptToEvaluateOnNewDocument', without);
  await page.evaluate("localStorage.removeItem('farmslot.cc.voiceEngine')");
  await reload(context);
  await drive.reach((s) => s.engine === 'gateway' && !s.micDisabled, 'the gateway', 60_000);
  await page.evaluate(`void (location.hash='#config/settings?section=chat-composer')`);
  await drive.click(ID('cc-voice-engine-local'));
  await page.evaluate(`void (location.hash=${JSON.stringify(chat)})`);
  await drive.reach((s) => s.engine === 'local', 'the on-device engine', 30_000);
  await reload(context);
  await drive.reach((s) => s.engine === 'local' && !s.micDisabled, 'the kept choice', 60_000);
  context.uploads.length = 0;
  const local = await dictate(context, HEARD);
  assert.deepEqual(context.uploads, [], 'on-device audio is not sent');
  await resize(page, 390, 844, true);
  await drive.shot('7-both-engines-390');
  await resize(page, 1440, 900, false);
  await page.evaluate(`void (location.hash='#config/settings?section=chat-composer')`);
  const { gatewayModel } = await drive.reach((s) => s.gatewayModel, 'the model of the gateway');
  assert.match(gatewayModel, new RegExp(`: ${MODEL} `));
  await drive.shot('8-gateway-model');
  await drive.click(ID('cc-voice-engine-gateway'));
  await page.evaluate(`void (location.hash=${JSON.stringify(chat)})`);
  await drive.reach((s) => s.engine === 'gateway', 'the choice made in Settings', 30_000);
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
    const first = await drive.reach((s) => s.mic && !s.micDisabled, 'the Voice button', 60_000);
    assert.equal(first.engine, 'local', 'the only engine');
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
    await drive.reach((s) => s.mic && !s.micDisabled, 'the Voice button', 60_000);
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
    results.progress = await step('upload progress', (c) => uploadProgress(c, FROM_GATEWAY));
    results.fullStorage = await step('full storage', (c) => fullStorage(c, FROM_GATEWAY));
    results.gatewayDown = await step('gateway down', gatewayDown);
    results.insecure = await step('plain HTTP', (c) => insecurePage(c, token));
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
