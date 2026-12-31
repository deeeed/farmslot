// The run evidence page's recording player: a scrubber with one bookmark per recorded step,
// Previous/Next step, and a subtitle naming the running step. Without scripts the plain
// video keeps its native controls.
import type { RunEvidenceView } from '@farmslot/adapter-sdk/evidence';

import type { RunEvidencePageContext, RunEvidenceSection } from './run-page.js';

type RunEvidenceVideo = RunEvidenceView['videos'][number];

/** The steps this recording shows, in playback order. */
function recordedSteps(view: RunEvidenceView, video: RunEvidenceVideo) {
  return view.steps
    .flatMap(({ cue, ...step }) =>
      cue && cue.videoPath === video.path ? [{ ...step, startMs: cue.startMs }] : [],
    )
    .sort((a, b) => a.startMs - b.startMs || a.traceIndex - b.traceIndex);
}

function stepPlayer(
  steps: ReturnType<typeof recordedSteps>,
  durationMs: number,
  context: RunEvidencePageContext,
): string {
  const { escape, formatMs } = context;
  const marks = steps.map((step) => {
    const intent = step.intent || step.nodeId;
    const label = `${intent} · ${formatMs(step.startMs)} · ${step.ok ? 'passed' : 'failed'}`;
    // Steps can sit a pixel apart; Previous/Next step reach them from the keyboard.
    return `<button type="button" tabindex="-1" class="step-mark${step.ok ? '' : ' failed'}" data-step-ms="${step.startMs}" data-trace-index="${step.traceIndex}" data-intent="${escape(intent)}" title="${escape(label)}" aria-label="${escape(label)}" style="--at:${Math.min(step.startMs / durationMs, 1)}"></button>`;
  });
  return `<div class="step-player" data-player="controls" hidden>
  <input type="range" data-player="scrub" min="0" max="${durationMs}" step="any" value="0" aria-label="Recording position">
  <div class="step-marks" role="group" aria-label="Recorded steps">${marks.join('')}</div>
  <div class="step-picker" data-player="picker" role="group" aria-label="Steps at this point" hidden></div>
  <div class="step-buttons"><button type="button" data-player="play">Play</button><button type="button" data-player="previous">Previous step</button><button type="button" data-player="next">Next step</button><button type="button" data-player="subtitles" aria-pressed="true">Subtitles</button><button type="button" data-player="full">Full screen</button><span class="step-time"><span data-player="time">0:00</span> / ${escape(formatMs(durationMs))}</span></div>
</div>`;
}

function figure(
  view: RunEvidenceView,
  video: RunEvidenceVideo,
  context: RunEvidencePageContext,
): string {
  const { escape } = context;
  const steps = recordedSteps(view, video);
  const media = `<video controls playsinline preload="metadata" data-video-path="${escape(video.path)}" src="${escape(context.fileUrl(video.path))}"></video>`;
  if (steps.length && video.durationMs)
    return `<figure data-step-player><div class="stage">${media}<p class="step-subtitle" data-player="subtitle" hidden></p></div>${stepPlayer(steps, video.durationMs, context)}</figure>`;
  return `<figure><div class="stage">${media}</div>${video.measured ? '' : '<figcaption>No measured timeline: it plays, but no claim or step seeks into it.</figcaption>'}</figure>`;
}

export const player: RunEvidenceSection = {
  id: 'player',
  render(view, context) {
    if (!view.videos.length)
      return `<section class="player"><p class="empty">${view.run?.status === 'running' ? 'The recording appears when the run ends.' : 'This run kept no recording.'}</p></section>`;
    return `<section class="player"><div class="recordings">${view.videos.map((video) => figure(view, video, context)).join('')}</div></section>`;
  },
};

export const PLAYER_STYLES = `
/* Sticky inside its own card: a sticky grid item would slide over the sections below. */
@media (min-width:1000px){.recordings{position:sticky;top:16px}}
.stage{position:relative;background:#000;border-radius:6px;overflow:hidden}.stage video{width:auto;max-width:100%;max-height:calc(100vh - 220px);margin:0 auto}
.step-subtitle{position:absolute;bottom:10px;left:50%;transform:translateX(-50%);width:max-content;max-width:calc(100% - 16px);margin:0;padding:6px 10px;border-left:3px solid #4ade80;border-radius:4px;background:rgba(0,0,0,.82);color:#fff;font-size:13px;line-height:1.35;overflow-wrap:anywhere;pointer-events:none}
.step-subtitle strong{color:#4ade80;white-space:nowrap}.step-subtitle small{opacity:.75;white-space:nowrap}.step-subtitle.failed{border-left-color:#f87171}.step-subtitle.failed strong{color:#f87171}
.step-player{margin-top:8px}.step-player input{display:block;width:100%;height:16px;margin:0;accent-color:var(--live)}
.step-marks{position:relative;height:18px;margin-top:2px}
/* The range thumb is 16px wide, so its centre travels 8px in from each end. */
.step-mark{position:absolute;top:0;left:calc(8px + (100% - 16px) * var(--at));width:11px;height:100%;padding:0;border:0;transform:translateX(-50%);background:linear-gradient(var(--ok),var(--ok)) center/3px 100% no-repeat;opacity:.65;cursor:pointer}
.step-mark.failed{z-index:1;background-image:linear-gradient(var(--bad),var(--bad));opacity:1}.step-mark:hover,.step-mark[aria-current=step]{z-index:2;background-size:5px 100%;opacity:1}
.step-buttons{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:8px}.step-time{margin-left:auto;font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums}
.step-buttons button,.step-picker button{font:inherit;font-size:12px;border:1px solid var(--line);background:transparent;color:var(--fg);border-radius:6px;padding:3px 10px;cursor:pointer}
.step-buttons button:hover:enabled,.step-picker button:hover,.step-buttons [aria-pressed=true]{border-color:var(--live);color:var(--live)}.step-buttons button:disabled{opacity:.45;cursor:default}
.step-picker:not([hidden]){display:flex;flex-direction:column;gap:4px;margin-top:6px;max-height:30vh;overflow:auto}.step-picker button{text-align:left}.step-picker .failed{border-color:var(--bad)}
figure:fullscreen{overflow:auto;padding:12px;background:var(--card)}figure:fullscreen .stage video{max-height:calc(100vh - 130px)}
@media (max-width:640px){.stage video{max-height:50vh}}
`;

// Each figure drives its own video. The scripts replace the native controls, which would
// cover the subtitle and hold a second scrubber. `note` comes from the page script.
export const PLAYER_SCRIPT = `
for(const figure of document.querySelectorAll('figure[data-step-player]')){
const video=figure.querySelector('video'),part=(name)=>figure.querySelector('[data-player='+name+']');
const [controls,subtitle,scrub,picker,play,previous,next,toggle,full,time]=['controls','subtitle','scrub','picker','play','previous','next','subtitles','full','time'].map(part);
const steps=[...figure.querySelectorAll('.step-mark')].map((mark)=>({mark,ms:Number(mark.dataset.stepMs)}));
let subtitles=true,drawn=null;
const now=()=>video.currentTime*1000;
const before=()=>steps.filter((step)=>step.ms<now()-1).at(-1),after=()=>steps.find((step)=>step.ms>now()+1);
const drawStep=(index)=>{
steps.forEach(({mark},at)=>{if(at===index)mark.setAttribute('aria-current','step');else mark.removeAttribute('aria-current')});
const mark=steps[index]?.mark;if(!mark)return subtitle.replaceChildren();
const line=(tag,text)=>Object.assign(document.createElement(tag),{textContent:text}),failed=mark.classList.contains('failed');
subtitle.className='step-subtitle'+(failed?' failed':'');subtitle.dataset.traceIndex=mark.dataset.traceIndex;
subtitle.replaceChildren(line('strong',failed?'✗ Fail':'✓ Pass'),' ',line('span',mark.dataset.intent),' ',line('small',(index+1)+'/'+steps.length))};
const draw=()=>{
/* A seek lands on the nearest clock tick, which can round below the step's own start. */
const index=steps.filter((step)=>step.ms<=now()+1).length-1;if(index!==drawn){drawn=index;drawStep(index)}
subtitle.hidden=!subtitles||index<0;subtitle.setAttribute('aria-live',video.paused?'polite':'off');
scrub.value=now();const seconds=Math.floor(video.currentTime);time.textContent=Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');
play.textContent=video.paused?'Play':'Pause';previous.disabled=!before();next.disabled=!after()};
const seek=(ms)=>{picker.hidden=true;const go=()=>{video.currentTime=ms/1000;draw()};if(video.readyState)go();else video.addEventListener('loadedmetadata',go,{once:true})};
const playPause=()=>{if(!video.paused)return video.pause();video.play().catch((error)=>{/* A pause or seek right after rejects with AbortError; that later action wins. */if(error.name!=='AbortError')note('Playback failed: '+error.message)})};
const pick=(under)=>{if(under.length===1)return seek(under[0].ms);
picker.replaceChildren(...under.map(({mark,ms})=>{const choice=document.createElement('button');choice.type='button';choice.textContent=mark.title;choice.dataset.traceIndex=mark.dataset.traceIndex;
if(mark.classList.contains('failed'))choice.className='failed';choice.addEventListener('click',()=>seek(ms));return choice}));picker.hidden=false};
/* Steps can sit a pixel apart and cover each other: offer every one under the pointer. */
for(const step of steps)step.mark.addEventListener('click',(event)=>{
const at=event.detail?event.clientX:NaN;/* A click without a pointer means the button itself. */
pick(steps.filter((other)=>{const box=other.mark.getBoundingClientRect();return other===step||(at>=box.left-1&&at<=box.right+1)}))});
scrub.addEventListener('input',()=>seek(Number(scrub.value)));
play.addEventListener('click',playPause);video.addEventListener('click',playPause);
previous.addEventListener('click',()=>{const step=before();if(step)seek(step.ms)});next.addEventListener('click',()=>{const step=after();if(step)seek(step.ms)});
toggle.addEventListener('click',()=>{subtitles=!subtitles;toggle.setAttribute('aria-pressed',subtitles);draw()});
if(figure.requestFullscreen)full.addEventListener('click',()=>{(document.fullscreenElement?document.exitFullscreen():figure.requestFullscreen()).catch((error)=>note('Full screen failed: '+error.message))});else full.hidden=true;
const follow=()=>{draw();if(!video.paused&&!video.ended)requestAnimationFrame(follow)};
video.addEventListener('play',follow);for(const name of ['pause','ended','seeked','loadedmetadata'])video.addEventListener(name,draw);
const failed=()=>{if(video.error)note('The recording cannot be played: '+(video.error.message||'error '+video.error.code))};video.addEventListener('error',failed);failed();
video.controls=false;controls.hidden=false;draw();
}
`;
