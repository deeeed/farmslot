// Dictation while a second tab deletes, saves or damages the model, or chooses the other engine.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

import { cached, HEARD, ID, MIC, press, reload, speak } from './dictation-page.mjs';
import { until } from './sessions-proof-stack.mjs';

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

export async function modelInOtherTabs(context, other) {
  const { page, drive } = context;
  const before = (await drive.state()).draft;
  await other.evaluate(`(async()=>{const c=await caches.open('${MODEL}');
      window.copy=await Promise.all((await c.keys()).map(async k=>[k.url,await (await c.match(k)).blob()]));return true;})()`);
  await speak(context);
  const deleted = `navigator.locks.request('${MODEL}',()=>caches.delete('${MODEL}'))`;
  assert.equal(await other.evaluate(deleted), true);
  await press(page, 'native-voice-stop');
  const kept = await drive.reach(
    (s) => s.draft !== before && !s.clips.length,
    'the held recording',
  );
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
  await drive.reach((s) => s.mic && !s.micDisabled, 'the Voice button', 60_000);
  await drive.click(MIC);
  await drive.reach((s) => s.recording, 'recording');
  await press(page, 'native-voice-cancel');
  await drive.reach((s) => !s.bar && s.mic === 'Voice', 'a cancelled recording');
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
export async function choiceInOtherTab(context, other) {
  const { page, drive, uploads } = context;
  const choose = (id) => other.evaluate(`localStorage.setItem('farmslot.cc.voiceEngine','${id}')`);
  const chosen = (id) => drive.reach((s) => s.engines.includes(`${id}*`), `${id} chosen`);
  const back = async () => {
    await chosen('local');
    await choose('gateway');
    await chosen('gateway');
  };
  /** The recording is not sent. It stays, and can still be transcribed here. */
  const kept = async (when) => {
    const { clips, recording } = await drive.reach((s) => s.clips[0]?.stage === 'failed', when);
    assert.match(clips[0].label, /On device is chosen/, when);
    assert.deepEqual(clips[0].buttons, ['Play', 'Transcribe Locally', 'Discard'], when);
    assert.equal(recording, false, when);
    await delay(500);
    assert.deepEqual(uploads, [], `${when}: nothing is sent`);
    await drive.click(ID('voice-clip-discard'));
    await drive.reach((s) => !s.clips.length, `${when}: a discarded recording`);
    return clips[0].label;
  };
  uploads.length = 0;
  await page.evaluate(`void (()=>{const media=navigator.mediaDevices,open=media.getUserMedia.bind(media);
    window.realOpen=open;media.getUserMedia=async(c)=>{await new Promise(r=>window.allow=r);return open(c);};
  })()`);
  await drive.click(MIC);
  await until(() => page.evaluate('!!window.allow'), 'the permission request');
  await choose('local');
  await drive.reach((s) => !s.bar && s.mic === 'Voice', 'a stopped request');
  await page.evaluate('void window.allow()');
  await delay(500);
  const stopped = await drive.state();
  assert.deepEqual([stopped.recording, stopped.clips, uploads], [false, [], []]);
  await back();
  await page.evaluate('void (navigator.mediaDevices.getUserMedia=window.realOpen)');
  await speak(context);
  await choose('local');
  const message = await kept('recording');
  await back();
  // The event of the other tab can arrive late, so Stop and Voice look at the choice themselves.
  await speak(context);
  await page.evaluate('void (window.deaf=true)');
  await choose('local');
  await press(page, 'native-voice-stop');
  // Its event never came, so this tab still shows the gateway until it draws again.
  await kept('before the event');
  await page.evaluate('void (window.deaf=false)');
  await back();
  await page.evaluate('void (window.deaf=true)');
  await choose('local');
  await chosen('gateway');
  await drive.click(MIC);
  const { bar } = await chosen('local');
  assert.equal(bar || null, null, 'Voice only shows the new choice');
  await page.evaluate('void (window.deaf=false)');
  assert.deepEqual(uploads, [], 'nothing is sent');
  return message;
}
