// Recordings that the gateway could not take, and microphones that did not open.
import assert from 'node:assert/strict';

import {
  HEARD,
  ID,
  MIC,
  origin,
  press,
  reload,
  speak,
  watchClips,
  withOtherTab,
} from './dictation-page.mjs';
import { driver, resize, startGateway, stopGateway, until } from './sessions-proof-stack.mjs';

const RECOVERY = ['Play', 'Retry Gateway', 'Transcribe Locally', 'Discard'];

/** On a slow connection the upload shows its percentage, and the words appear as they are heard. */
export async function uploadProgress(context, answer) {
  const { page, drive, uploads } = context;
  const before = (await drive.state()).draft;
  const texts = await watchClips(context);
  await speak(context);
  await page.session.call('Network.emulateNetworkConditions', {
    ...{ offline: false, latency: 0, downloadThroughput: -1 },
    uploadThroughput: 20_000,
  });
  uploads.length = 0;
  await press(page, 'native-voice-stop');
  const pending = await drive.reach((s) => s.clips.length, 'a recording that uploads');
  assert.equal(pending.mic, 'Voice');
  assert.equal(pending.micDisabled, false, 'the composer is free while it uploads');
  await drive.shot('10-uploading');
  await drive.reach((s) => s.draft !== before && !s.clips.length, 'the transcript', 60_000);
  await page.session.call('Network.emulateNetworkConditions', {
    ...{ offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
  });
  const seen = await texts();
  const percents = seen.flatMap((text) => /^Uploading (\d+)%$/.exec(text)?.[1] ?? []).map(Number);
  assert.ok(
    percents.some((percent) => percent > 0 && percent < 100),
    seen.join(' | '),
  );
  assert.ok(
    seen.some((text) => text && text !== answer && answer.startsWith(text)),
    `no words before the end: ${seen.join(' | ')}`,
  );
  assert.equal(uploads.length, 1);
  assert.match(decodeURIComponent(uploads[0]), /\?context=.*keywords/);
  return seen;
}

/** With the browser's storage full, a text waits in its recording until the user takes it. */
export async function fullStorage({ page, drive, chat }, answer) {
  const before = (await drive.state()).draft;
  await speak({ drive });
  await page.evaluate(`void (()=>{for(let size=4<<20,n=0;size;)
    try{localStorage.setItem('proof-filler-'+n,'x'.repeat(size));n++;}catch{size>>=1;}})()`);
  await press(page, 'native-voice-stop');
  const waits = (s) => s.clips[0]?.stage === 'failed';
  const held = await drive.reach(waits, 'a text that waits');
  assert.match(held.clips[0].label, /could not save the text in your draft/);
  assert.deepEqual(held.clips[0].buttons, ['Play', 'Add to message', 'Discard']);
  assert.equal(held.draft, before);
  await drive.shot('14-storage-full');
  await page.evaluate("void (location.hash='#fleet')");
  await drive.reach((s) => !s.mic, 'another view');
  await page.evaluate(`void (location.hash=${JSON.stringify(chat)})`);
  await drive.reach((s) => waits(s) && s.mic, 'the text after coming back', 60_000);
  await drive.click(ID('voice-clip-add'));
  const { draft } = await drive.reach((s) => !s.clips.length && s.draft !== before, 'the text');
  assert.ok(draft.endsWith(answer), draft);
  await page.evaluate(`void Object.keys(localStorage).filter(k=>k.startsWith('proof-filler-'))
    .forEach(k=>localStorage.removeItem(k))`);
  return held.clips[0].label;
}

/** The gateway goes away while the user speaks: the recording stays, plays, and has three ways on. */
export async function gatewayDown(context) {
  const { page, drive, errors } = context;
  const before = (await drive.state()).draft;
  const texts = await watchClips(context);
  await speak(context);
  await stopGateway();
  await press(page, 'native-voice-stop');
  await drive.reach((s) => s.clips[0]?.stage === 'failed', 'a failed upload');
  const seen = await texts();
  assert.ok(
    seen.some((text) => /retrying/.test(text)),
    `it retried: ${seen.join(' | ')}`,
  );
  const failed = await drive.state();
  assert.deepEqual(failed.clips[0].buttons, RECOVERY);
  assert.match(failed.clips[0].duration, /^0:0[4-6]$/);
  assert.equal(failed.draft, before);
  await drive.shot('11-gateway-down');
  await resize(page, 390, 844, true);
  await drive.shot('12-gateway-down-390');
  await resize(page, 1440, 900, false);

  await drive.click(ID('voice-clip-play'));
  await drive.reach(
    (s) => s.clips[0].buttons[0] === 'Pause' && /^0:0[1-9] \//.test(s.clips[0].duration),
    'the recording plays',
  );
  await drive.click(ID('voice-clip-play'));
  await drive.reach((s) => s.clips[0].buttons[0] === 'Play', 'it pauses');
  await drive.click(ID('voice-clip-retry'));
  await drive.reach((s) => s.clips[0].stage !== 'failed', 'another attempt');
  await drive.reach((s) => s.clips[0].stage === 'failed', 'a gateway that is still away');
  await drive.click(ID('voice-clip-local'));
  const local = await drive.reach(
    (s) => !s.clips.length && s.draft !== before,
    'the local text',
    30_000,
  );
  assert.match(local.draft.slice(before.length), HEARD);

  // A second recording outlives the page, and is sent only when asked.
  await startGateway();
  await reload(context);
  await drive.reach((s) => s.mic && !s.micDisabled, 'the Voice button', 60_000);
  await speak(context);
  await stopGateway();
  await press(page, 'native-voice-stop');
  await drive.reach((s) => s.clips[0]?.stage === 'failed', 'a second failed upload');
  await startGateway();
  context.uploads.length = 0;
  const restored = await withOtherTab(context, async (other) => {
    // The other tab is next in line for the recording, and has it once this page reloads.
    await other.evaluate(`void navigator.locks.query().then(({held})=>{
      const {name}=held.find(l=>l.name.startsWith('farmslot-voice-clips:'));
      return navigator.locks.request(name,()=>new Promise(r=>window.closeTab=r));})`);
    await until(
      () => other.evaluate('navigator.locks.query().then(({pending})=>pending.length>0)'),
      'the other tab in line',
    );
    await reload(context);
    await until(() => other.evaluate('!!window.closeTab'), 'the other tab holds the recording');
    await drive.reach((s) => s.mic && !s.micDisabled, 'the Voice button', 60_000);
    assert.deepEqual((await drive.state()).clips, [], 'one tab at a time has a recording');
    await other.evaluate('void window.closeTab()');
    return drive.reach((s) => s.clips[0]?.stage === 'failed', 'the recording of the other tab');
  });
  assert.deepEqual(context.uploads, []);
  await drive.click(ID('voice-clip-retry'));
  const text = await drive.reach((s) => !s.clips.length && s.draft !== restored.draft, 'its text');
  errors.length = 0; // The page's requests failed while the gateway was away.
  return { error: failed.clips[0].label, local: local.draft, retried: text.draft };
}

/** A refused microphone says why, and both ways on are in reach on a narrow screen. */
export async function refusedMicrophone(context, grant) {
  const { browser, page, drive } = context;
  await grant(browser, 'denied');
  await drive.click(MIC);
  const refused = await drive.reach((s) => s.problem, 'a refused microphone');
  assert.equal(refused.problem, 'site-blocked');
  assert.match(refused.bar, /site settings/);
  await drive.shot('5-denied');
  await resize(page, 390, 844, true);
  await drive.click(ID('native-voice-error'));
  assert.deepEqual((await drive.state()).actions, ['Try again', 'Dismiss']);
  await drive.shot('5-denied-390');
  await resize(page, 1440, 900, false);
  await drive.click(ID('native-voice-dismiss'));
  await drive.reach((s) => !s.bar, 'a dismissed message');
  await drive.click(MIC);
  await drive.reach((s) => s.problem, 'the message again');
  await grant(browser, 'granted');
  await drive.click(ID('native-voice-try-again'));
  await drive.reach((s) => s.recording, 'recording after Try again');
  await press(page, 'native-voice-cancel');
  await drive.reach((s) => !s.bar && s.mic === 'Voice', 'a cancelled recording');
  return refused.bar;
}

/** The same app over plain HTTP, where browsers have no microphone at all. */
export async function insecurePage(context, token) {
  return withOtherTab(context, async (page) => {
    const drive = driver(page, context.state);
    await page.session.call('Emulation.setFocusEmulationEnabled', { enabled: true });
    await resize(page, 390, 844, true);
    await page.session.call('Page.navigate', {
      url: `${origin.replace('127.0.0.1', 'farm.test')}/${context.chat}`,
    });
    await page.waitForSelector('.auth-secret', { timeoutMs: 60_000 });
    await page.setInput('.auth-secret', token);
    await page.click('.auth-submit');
    await until(() => page.evaluate("!!document.querySelector('.fa-main')"), 'the app', 60_000);
    await drive.click("named('BUTTON','Got it')");
    await drive.reach((s) => s.mic && !s.micDisabled, 'the Voice button', 60_000);
    await drive.click(MIC);
    const { bar, problem, actions } = await drive.reach((s) => s.problem, 'the reason');
    assert.equal(problem, 'insecure');
    assert.match(bar, /only on HTTPS or localhost.*http:\/\/farm\.test/);
    assert.deepEqual(actions, ['Try again', 'Dismiss']);
    await drive.shot('13-insecure-390');
    return bar;
  });
}
