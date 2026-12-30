// The browser side of prove-local-dictation.mjs: Chrome pages, what they show, and speaking into them.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

export const cdpPort = Number((process.env.FARMSLOT_CDP_PORT ??= '9391'));
/** Said twice, so the text cannot come from the clip that Settings tests with. */
export const HEARD = /please report current status\W+please report current status/i;

const { CdpSession, CdpWebPage } =
  await import('../../../../packages/recipe-runner/src/runtime/cdp.ts');
const { driver, inPage, until, url } = await import('./sessions-proof-stack.mjs');
export const origin = url.replace('ws:', 'http:');

export async function openPage() {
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
  const drive = driver(page, STATE);
  return { browser, page, errors, downloads, uploads, drive, state: STATE };
}

const STATE = `const composer=id('native-message');
  return {
    mic:id('native-voice-dictate')?.textContent.trim()??null,
    micDisabled:Boolean(id('native-voice-dictate')?.disabled),
    bar:text(id('native-voice-bar')),
    problem:id('native-voice-bar')?.dataset.problem??null,
    actions:all.filter(e=>e.tagName==='BUTTON'&&e.closest?.('[data-testid="native-voice-bar"]')&&shown(e)
      &&!hit(e.getBoundingClientRect().x+4,e.getBoundingClientRect().y+4,e)
      &&e.getBoundingClientRect().right<=innerWidth).map(text),
    recording:Boolean(id('native-voice-stop')),
    clips:ids('voice-clip').map(c=>({stage:c.dataset.stage,
      label:text(c.querySelector('[data-testid=voice-clip-stage]')),
      duration:text(c.querySelector('[data-testid=voice-clip-duration]')),
      buttons:[...c.querySelectorAll('button')].filter(shown).map(text)})),
    gatewayModel:text(id('cc-voice-gateway-model')),
    draft:composer?(composer.value??composer.textContent):null,
    engines:all.filter(e=>e.dataset?.choiceValue&&e.dataset.testid?.startsWith('native-voice-dictate-engine')&&shown(e))
      .map(e=>e.dataset.choiceValue+(e.getAttribute('aria-pressed')==='true'?'*':'')),
    model:id('local-voice-ready')?'ready':id('local-voice-progress')?'downloading':id('local-voice-download')?'missing':null,
    received:id('local-voice-progress')?.value??null,
    modelError:text(id('local-voice-error')),
    test:text(id('local-voice-test-result')),
  };`;
export const ID = (name) => `id('${name}')`;
export const MIC = ID('native-voice-dictate');

export const cached = (page) =>
  page.evaluate(`(async()=>{const found={};for(const name of await caches.keys())
    found[name]=(await (await caches.open(name)).keys()).map(r=>r.url.split('/').slice(-2).join('/'));
    return found;})()`);

/** Presses on an element the moment it exists: a transcription can end within half a second. */
export async function press(page, name) {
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
export async function speak({ drive }) {
  await drive.click(MIC);
  await drive.reach((s) => s.recording, 'recording');
  await delay(4_300);
}

export async function dictate(context, wanted) {
  const before = (await context.drive.state()).draft;
  await speak(context);
  const since = Date.now();
  await press(context.page, 'native-voice-stop');
  const { draft } = await context.drive.reach(
    (s) => s.draft !== before && !s.bar && !s.clips.length,
    'the transcript',
  );
  assert.match(draft.slice(before.length), wanted);
  return { draft, stopToTextMs: Date.now() - since };
}

/** Every text the recordings show from now on: some stages last less than a frame. */
export async function watchClips({ page }) {
  await page.evaluate(
    inPage(`window.clipTexts=[];window.clipWatcher?.disconnect();
      const root=id('native-message').getRootNode();
      window.clipWatcher=new MutationObserver(()=>{
        for(const e of root.querySelectorAll('[data-testid=voice-clip-stage],[data-testid=voice-clip-partial]')){
          const t=e.textContent.trim();
          if(!window.clipTexts.includes(t))window.clipTexts.push(t);
        }});
      window.clipWatcher.observe(root,{subtree:true,childList:true,characterData:true});`),
  );
  return () => page.evaluate('window.clipTexts');
}

export async function reload({ page }) {
  await page.evaluate('window.proofOld=true');
  await page.session.call('Page.reload');
  await until(
    () =>
      page.evaluate("!window.proofOld&&!!document.querySelector('.fa-main')").catch(() => false),
    'a new page',
    60_000,
  );
}

/** The bytes of the model that the page still holds: far less than its 35 MB once it is done. */
export async function modelIsReleased({ page }, when) {
  await page.session.call('HeapProfiler.collectGarbage');
  const { backingStorageSize } = await page.session.call('Runtime.getHeapUsage');
  assert.ok(backingStorageSize < 25e6, `${when}, ${backingStorageSize} bytes are still held`);
  return Math.round(backingStorageSize / 1e6);
}

/** Works with a second tab of the same browser, which shares the storage and the locks. */
export async function withOtherTab({ browser }, work) {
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
