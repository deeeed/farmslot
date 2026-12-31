// A recording's steps in the media viewer, end to end: a private gateway serves a recording that
// was retained straight from its slot, and real clicks use its bookmarks, step buttons and
// subtitles on a desktop and a phone.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-recording-steps.mjs
// RECORDING_PROOF_PACKAGE=<recipe run directory> plays a real recording instead of a generated one.
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { env, log, open, resize, runProof, temporary } from './lib/sessions-proof-stack.mjs';
import { pointerGestureEvents } from './cdp-pointer.mjs';

env.FARMSLOT_ROOT = path.join(temporary, 'farm');
for (const marker of ['CLAUDE.md', 'scripts/dev.sh', 'services/gateway/package.json']) {
  mkdirSync(path.dirname(path.join(env.FARMSLOT_ROOT, marker)), { recursive: true });
  writeFileSync(path.join(env.FARMSLOT_ROOT, marker), '');
}

const STATE = `const viewer=all.find(e=>e.tagName==='MEDIA-LIGHTBOX'&&e.open);
  const video=viewer?.shadowRoot.querySelector('video.ml-video');
  const box=e=>{const b=e?.getBoundingClientRect();return b?{left:b.left,right:b.right,top:b.top,bottom:b.bottom}:null;};
  const onScreen=e=>{const b=box(e);if(!b)return null;
    for(let up=e.parentElement;up;up=up.parentElement??up.getRootNode().host??null){
      if(!/auto|scroll|hidden/.test(getComputedStyle(up).overflowY))continue;
      const o=box(up);
      for(const k of ['left','top'])b[k]=Math.max(b[k],o[k]);for(const k of ['right','bottom'])b[k]=Math.min(b[k],o[k]);}
    return {left:Math.max(b.left,0),top:Math.max(b.top,0),right:Math.min(b.right,innerWidth),bottom:Math.min(b.bottom,innerHeight)};};
  const subtitle=id('video-subtitle');
  return {ready:(video?.readyState??0)>=2&&!video.seeking,time:(video?.currentTime??0)*1000,paused:video?.paused??true,
    duration:(video?.duration??0)*1000,video:box(video),
    marks:ids('video-bookmark').map(e=>({trace:e.dataset.traceIndex,label:e.title,failed:e.classList.contains('failed'),active:e.classList.contains('active')})),
    subtitle:text(subtitle),subtitleTrace:subtitle?.dataset.traceIndex??'',subtitleFailed:Boolean(subtitle?.classList.contains('failed')),
    subtitleBox:box(subtitle),body:box(viewer?.shadowRoot.querySelector('.ml-body')),bookmarksBox:box(ids('video-bookmark')[0]?.parentElement),
    subtitleShown:onScreen(subtitle),videoShown:onScreen(video),
    choices:ids('video-step-choice').map(e=>e.dataset.traceIndex),focused:viewer?.shadowRoot.activeElement?.dataset.testid??'',
    problem:text(viewer).match(/No verified recording timeline[^.]*/)?.[0]??''};`;

const button = (name) => `id(${JSON.stringify(name)})`;
const player = (label) =>
  `all.find(e=>e.tagName==='BUTTON'&&e.closest('.ml-video-controls')&&e.textContent.trim()==='${label}')`;
const contains = (outer, inner) =>
  ['left', 'top'].every((side) => inner[side] >= outer[side] - 1) &&
  ['right', 'bottom'].every((side) => inner[side] <= outer[side] + 1);

/** With the bookmarks in view, the whole subtitle and most of the picture are on screen too. */
async function assertReadable(drive) {
  await drive.read(`ids('video-bookmark')[0].scrollIntoView({block:'end'});return true;`);
  const s = await drive.state();
  const seen = JSON.stringify(s);
  assert.ok(contains(s.video, s.subtitleBox), `subtitle over the picture: ${seen}`);
  assert.ok(contains(s.subtitleShown, s.subtitleBox), `whole subtitle on screen: ${seen}`);
  const height = (box) => box.bottom - box.top;
  assert.ok(height(s.videoShown) > height(s.video) / 2, `picture on screen: ${seen}`);
}

/** Without scrolling, a desktop viewer shows the whole picture, its subtitle and the bookmarks. */
async function assertFits(drive) {
  const s = await drive
    .read(
      `all.find(e=>e.tagName==='MEDIA-LIGHTBOX'&&e.open).shadowRoot.querySelector('.ml-body').scrollTop=0;return true;`,
    )
    .then(drive.state);
  const seen = JSON.stringify({ body: s.body, video: s.video, bookmarks: s.bookmarksBox });
  assert.ok(contains(s.body, s.video), `whole picture in view: ${seen}`);
  assert.ok(contains(s.body, s.bookmarksBox), `bookmarks in view: ${seen}`);
  if (s.subtitleBox)
    assert.ok(contains(s.video, s.subtitleBox), `subtitle in the picture: ${seen}`);
}

/** A bookmark whose own middle is covered by its neighbours, and where that middle is. */
const covered = (drive) =>
  drive.read(`ids('video-bookmark')[0].scrollIntoView({block:'center'});
    for(const e of ids('video-bookmark')){const b=e.getBoundingClientRect(),x=b.left+b.width/2,y=b.top+b.height/2;
    if(e.getRootNode().elementFromPoint(x,y)!==e&&e.getRootNode().elementFromPoint(x,y)?.dataset.testid==='video-bookmark')return {trace:e.dataset.traceIndex,x,y};}return null;`);

async function press(page, key, windowsVirtualKeyCode, text) {
  const event = { key, code: key === ' ' ? 'Space' : key, windowsVirtualKeyCode };
  await page.session.call('Input.dispatchKeyEvent', { type: 'keyDown', ...event, text });
  await page.session.call('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
}

/** The bookmark with the most room around it, so a real pointer can only mean that one. */
async function roomiest(drive) {
  return drive.read(`const at=ids('video-bookmark').map(e=>({i:e.dataset.traceIndex,x:e.getBoundingClientRect().left}));
    return at.map((m,n)=>({i:m.i,room:Math.min(n?m.x-at[n-1].x:0,n<at.length-1?at[n+1].x-m.x:0)}))
      .sort((a,b)=>b.room-a.room)[0].i;`);
}

async function proveSteps({ page, drive, runs }, name, width, height, mobile) {
  const { reach, click, shot } = drive;
  await resize(page, width, height, mobile);
  await open(
    { page },
    `#run/${runs.run}?artifactRun=${runs.run}&artifact=${encodeURIComponent(runs.video)}`,
  );
  const loaded = await reach((s) => s.ready && s.marks.length > 1, 'the recording and its steps');
  assert.equal(loaded.problem, '', 'the retained recording keeps its timeline');
  if (!mobile) await assertFits(drive);
  // Chrome blocks autoplay before the first click and leaves it armed; an explicit play ends that.
  if (loaded.paused) await click(player('Play'));
  await reach((s) => !s.paused, 'playing');
  await click(player('Pause'));
  await reach((s) => s.paused, 'paused');

  const trace = await roomiest(drive);
  await click(`ids('video-bookmark').find(e=>e.dataset.traceIndex==='${trace}')`);
  const jumped = await reach((s) => s.ready && s.subtitleTrace === trace, 'a bookmark click');
  const mark = jumped.marks.find((entry) => entry.trace === trace);
  assert.ok(mark.active, 'its bookmark is highlighted');
  assert.ok(
    mark.label.startsWith(jumped.subtitle.replace(/^\S+ \S+ | \d+\/\d+$/g, '')),
    mark.label,
  );
  await assertReadable(drive);
  if (!mobile) await assertFits(drive);
  await shot(`${name}-1-bookmark`);

  await click(button('video-next-step'));
  const next = await reach((s) => s.ready && s.time > jumped.time + 1, 'the next step');
  assert.notEqual(next.subtitle, jumped.subtitle, 'the subtitle follows');
  await click(button('video-previous-step'));
  await reach((s) => s.ready && s.subtitleTrace === trace, 'the previous step');

  // Previous step was clicked, so Space plays; reached with Tab, Next step keeps its own Space.
  await press(page, ' ', 32, ' ');
  await reach((s) => !s.paused, 'Space plays after a click');
  await click(player('Pause'));
  const before = await reach((s) => s.paused, 'paused again');
  await click(`ids('video-bookmark').find(e=>e.dataset.traceIndex==='${trace}')`);
  await click(button('video-previous-step'));
  for (let tabs = 0; tabs < 5; tabs += 1) {
    if ((await drive.state()).focused === 'video-next-step') break;
    await press(page, 'Tab', 9);
  }
  const focused = await reach((s) => s.ready && s.focused === 'video-next-step', 'Tab to Next');
  await press(page, ' ', 32, ' ');
  const stepped = await reach((s) => s.ready && s.time > focused.time + 1, 'Space on Next step');
  assert.ok(before.paused && stepped.paused, 'Space on a focused button does not start playback');

  const crowded = await covered(drive);
  if (crowded) {
    log(name, `step ${crowded.trace} is covered by its neighbours`);
    for (const event of pointerGestureEvents(crowded))
      await page.session.call('Input.dispatchMouseEvent', event);
    const asked = await reach((s) => s.choices.includes(crowded.trace), 'a choice of steps');
    assert.ok(asked.choices.length > 1);
    await shot(`${name}-3-choice`);
    await click(`ids('video-step-choice').find(e=>e.dataset.traceIndex==='${crowded.trace}')`);
    const chosen = await reach((s) => s.ready && s.subtitleTrace === crowded.trace, 'the choice');
    assert.equal(chosen.choices.length, 0, 'choosing closes the list');
  }
  await click(`ids('video-bookmark').find(e=>e.dataset.traceIndex==='${trace}')`);
  await reach((s) => s.ready && s.subtitleTrace === trace, 'back at the first bookmark');

  await click(player('Play'));
  const played = await reach(
    (s) => s.time > next.time + 100 && s.subtitleTrace !== trace,
    'playback runs past the step, and the subtitle with it',
  );
  await click(player('Pause'));

  const failed = played.marks.find((entry) => entry.failed);
  if (failed) {
    await click(`ids('video-bookmark').find(e=>e.dataset.traceIndex==='${failed.trace}')`);
    const seen = await reach((s) => s.ready && s.subtitleTrace === failed.trace, 'the failed step');
    assert.ok(seen.subtitleFailed && /Fail/.test(seen.subtitle), seen.subtitle);
    await assertReadable(drive);
    await shot(`${name}-2-failed`);
  }
  await click(button('video-subtitles-toggle'));
  await reach((s) => !s.subtitle && s.marks.length > 1, 'subtitles off, bookmarks kept');
  log(name, `${loaded.marks.length} steps`);
  return {
    steps: loaded.marks.length,
    clicked: mark.label,
    atMs: jumped.time,
    covered: crowded?.trace,
  };
}

await runProof(
  'apps/command-center/scripts/recording-steps-proof-fixture.mts',
  STATE,
  async (context) => {
    const desktop = await proveSteps(context, 'desktop', 1440, 900, false);
    const phone = await proveSteps(context, 'phone', 390, 844, true);
    return { desktop, phone };
  },
);
