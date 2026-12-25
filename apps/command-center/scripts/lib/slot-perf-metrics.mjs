// Numbers for prove-slot-view-perf.mjs: main-thread times from a trace, and median and p95.
export const TRACE_CATEGORIES = ['devtools.timeline', 'disabled-by-default-devtools.timeline'];

const KINDS = {
  FunctionCall: 'scripting',
  EvaluateScript: 'scripting',
  EventDispatch: 'scripting',
  FireAnimationFrame: 'scripting',
  TimerFire: 'scripting',
  RunMicrotasks: 'scripting',
  MajorGC: 'scripting',
  MinorGC: 'scripting',
  UpdateLayoutTree: 'recalcStyle',
  Layout: 'layout',
  PrePaint: 'paint',
  Paint: 'paint',
  Layerize: 'paint',
  Commit: 'paint',
  UpdateLayer: 'paint',
};

/**
 * Milliseconds of the page's main thread by kind, each event without the ones inside it: a layout
 * a script forces is layout, not script.
 */
export function tracedTimes(events) {
  const times = { scripting: 0, recalcStyle: 0, layout: 0, paint: 0, longestTask: 0, longTasks: 0 };
  const perThread = new Map();
  for (const event of events) {
    if (event.ph !== 'X') continue;
    const thread = `${event.pid}:${event.tid}`;
    if (!perThread.has(thread)) perThread.set(thread, []);
    perThread.get(thread).push(event);
  }
  // The page's main thread is the one that styles it.
  const styled = (list) => list.filter(({ name }) => name === 'UpdateLayoutTree').length;
  const [main = []] = [...perThread.values()].sort((a, b) => styled(b) - styled(a));
  main.sort((a, b) => a.ts - b.ts || (b.dur ?? 0) - (a.dur ?? 0));
  const open = [];
  for (const { name, ts, dur = 0 } of main) {
    const ms = dur / 1000;
    if (name === 'RunTask') {
      times.longestTask = Math.max(times.longestTask, ms);
      if (ms >= 50) times.longTasks += 1;
    }
    const kind = KINDS[name];
    if (!kind) continue;
    while (open.length && open.at(-1).end <= ts) open.pop();
    if (open.length) times[open.at(-1).kind] -= ms;
    times[kind] += ms;
    open.push({ end: ts + dur, kind });
  }
  return times;
}

/** Nearest rank: with fewer than 20 samples the p95 is the highest one. */
function quantile(sorted, share) {
  return sorted[Math.max(0, Math.ceil(sorted.length * share) - 1)];
}

/** Median and p95 per number; the counts by name are those of the last sample. */
export function summarize(samples) {
  const { byTag, byMethod, ...numbers } = samples.at(-1);
  const summary = { byTag, byMethod, walls: samples.map(({ wall }) => Math.round(wall)) };
  for (const key of Object.keys(numbers)) {
    const sorted = samples.map((sample) => sample[key]).sort((a, b) => a - b);
    summary[key] = { median: quantile(sorted, 0.5), p95: quantile(sorted, 0.95) };
  }
  return summary;
}

/** Counts renders, `<style>` changes and gateway calls, and times what the page shows. */
export const PROBE = `(()=>{
  const perf=window.__perf={renders:{},styles:0,sent:{}};
  const Native=window.WebSocket;
  window.WebSocket=class extends Native{
    send(data){
      if(typeof data==='string'&&data.startsWith('{')){const f=JSON.parse(data);if(f.type==='req')perf.sent[f.method]=(perf.sent[f.method]??0)+1;}
      return super.send(data);}
  };
  const isStyle=(n)=>n?.nodeName==='STYLE';
  const observer=new MutationObserver((records)=>{for(const r of records)
    if(isStyle(r.target)||isStyle(r.target.parentNode)||[...r.addedNodes,...r.removedNodes].some((n)=>isStyle(n)||n.querySelector?.('style'))) perf.styles++;});
  const watch=(root)=>observer.observe(root,{childList:true,subtree:true,characterData:true});
  watch(document);
  const attach=Element.prototype.attachShadow;
  Element.prototype.attachShadow=function(init){const root=attach.call(this,init);watch(root);return root;};
  const define=customElements.define.bind(customElements);
  let patched=false;
  customElements.define=(name,type,options)=>{
    for(let p=type.prototype;!patched&&p;p=Object.getPrototypeOf(p))
      if(Object.hasOwn(p,'performUpdate')){const run=p.performUpdate;patched=true;
        p.performUpdate=function(){if(this.isUpdatePending){const t=this.localName;perf.renders[t]=(perf.renders[t]??0)+1;}return run.call(this);};}
    return define(name,type,options);};
  // Wall time: from the action to the frame after the page shows its result.
  perf.when=(check,action)=>new Promise((resolve,reject)=>{
    const started=performance.now();
    action?.();
    const step=()=>{
      if(check()) requestAnimationFrame(()=>{const c=new MessageChannel();c.port1.onmessage=()=>resolve(performance.now()-started);c.port2.postMessage(0);});
      else if(performance.now()-started>20000) reject(new Error('never shown: '+check));
      else requestAnimationFrame(step);};
    step();});
})()`;
