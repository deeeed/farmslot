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

env.FARMSLOT_ROOT = path.join(temporary, 'farm');
for (const marker of ['CLAUDE.md', 'scripts/dev.sh', 'services/gateway/package.json']) {
  mkdirSync(path.dirname(path.join(env.FARMSLOT_ROOT, marker)), { recursive: true });
  writeFileSync(path.join(env.FARMSLOT_ROOT, marker), '');
}

const STATE = `const viewer=all.find(e=>e.tagName==='MEDIA-LIGHTBOX'&&e.open);
  const video=viewer?.shadowRoot.querySelector('video.ml-video');
  const box=e=>{const b=e?.getBoundingClientRect();return b?{left:b.left,right:b.right,top:b.top,bottom:b.bottom}:null;};
  const subtitle=id('video-subtitle');
  return {ready:(video?.readyState??0)>=2&&!video.seeking,time:(video?.currentTime??0)*1000,paused:video?.paused??true,
    duration:(video?.duration??0)*1000,video:box(video),
    marks:ids('video-bookmark').map(e=>({trace:e.dataset.traceIndex,label:e.title,failed:e.classList.contains('failed'),active:e.classList.contains('active')})),
    subtitle:text(subtitle),subtitleTrace:subtitle?.dataset.traceIndex??'',subtitleFailed:Boolean(subtitle?.classList.contains('failed')),
    subtitleBox:box(subtitle),
    problem:text(viewer).match(/No verified recording timeline[^.]*/)?.[0]??''};`;

const button = (name) => `id(${JSON.stringify(name)})`;
const player = (label) =>
  `all.find(e=>e.tagName==='BUTTON'&&e.closest('.ml-video-controls')&&e.textContent.trim()==='${label}')`;
const inside = (inner, outer) =>
  inner.left >= outer.left - 1 && inner.right <= outer.right + 1 && inner.bottom <= outer.bottom;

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
  assert.ok(inside(jumped.subtitleBox, jumped.video), JSON.stringify(jumped));
  await shot(`${name}-1-bookmark`);

  await click(button('video-next-step'));
  const next = await reach((s) => s.ready && s.time > jumped.time + 1, 'the next step');
  assert.notEqual(next.subtitle, jumped.subtitle, 'the subtitle follows');
  await click(button('video-previous-step'));
  await reach((s) => s.ready && s.subtitleTrace === trace, 'the previous step');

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
    await shot(`${name}-2-failed`);
  }
  await click(button('video-subtitles-toggle'));
  await reach((s) => !s.subtitle && s.marks.length > 1, 'subtitles off, bookmarks kept');
  log(name, `${loaded.marks.length} steps`);
  return { steps: loaded.marks.length, clicked: mark.label, atMs: jumped.time };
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
