// Styles and script of perf-board.mts, inlined into the board.
export const BOARD_CSS = `
:root{--page:#f9f9f9;--surface:#fff;--ink:#191919;--soft:#5c5c5c;--line:#e7e7e7;--axis:#8a8a8a;--series:#257de0;--good:#006c10;--warn:#7a5200;--bad:#b3261e;--bad-bg:#fdecea;--good-bg:#eaf6ec;--warn-bg:#fdf3dc}
@media(prefers-color-scheme:dark){:root:not([data-theme=light]){--page:#0b0b0b;--surface:#191919;--ink:#efefef;--soft:#a6a6a6;--line:#303030;--axis:#777;--series:#338ced;--good:#53c556;--warn:#fbb315;--bad:#ff8a80;--bad-bg:#3a1614;--good-bg:#12281a;--warn-bg:#33270a}}
:root[data-theme=dark]{--page:#0b0b0b;--surface:#191919;--ink:#efefef;--soft:#a6a6a6;--line:#303030;--axis:#777;--series:#338ced;--good:#53c556;--warn:#fbb315;--bad:#ff8a80;--bad-bg:#3a1614;--good-bg:#12281a;--warn-bg:#33270a}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;background:var(--page);color:var(--ink);font:14px/1.45 system-ui,sans-serif}
main{max-width:1200px;margin:0 auto;padding:24px 16px 48px}
h1{font-size:24px;margin:0 0 4px}
h2{font-size:16px;margin:0 0 8px}
header p{color:var(--soft);margin:0;display:flex;flex-wrap:wrap;gap:2px 16px}
.controls{display:flex;flex-wrap:wrap;gap:12px;align-items:center;margin:16px 0}
button{font:inherit;color:var(--ink);background:var(--surface);border:1px solid var(--axis);border-radius:6px;padding:6px 12px;cursor:pointer}
label{display:flex;gap:6px;align-items:center;padding:6px 0;cursor:pointer}
.banner,.suite{background:var(--surface);border:1px solid var(--line);border-radius:8px;padding:16px;margin:0 0 16px}
.banner{background:var(--warn-bg)}
.banner.bad{background:var(--bad-bg);border-color:var(--bad)}
.banner.good{background:var(--good-bg)}
.banner h2:last-child,.banner p{margin:0}
.banner ul{margin:0;padding-left:20px;overflow-wrap:anywhere}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
thead th{color:var(--soft);font-weight:500;font-size:12px}
th,td{text-align:right;padding:6px 8px;border-top:1px solid var(--line)}
thead th{border:0}
th:first-child{text-align:left;font-weight:500;overflow-wrap:anywhere}
th:nth-child(2),td.trend,th:last-child,td:last-child{text-align:left}
td{white-space:nowrap}
thead th:nth-child(2){width:236px}
thead th:nth-child(n+3){width:88px}
thead th:last-child{width:148px}
small{color:var(--soft);font-weight:400;font-size:12px}
.state{white-space:nowrap;color:var(--soft)}
.state.ok{color:var(--good)}.state.warning{color:var(--warn)}
.state.breach,.state.regression{color:var(--bad);font-weight:600}
.spark{display:block;touch-action:pan-y}
.spark polyline{fill:none;stroke:var(--series);stroke-width:2;stroke-linejoin:round;stroke-linecap:round}
.spark .last{fill:var(--series);stroke:var(--surface);stroke-width:2}
.spark .base{stroke:var(--axis);stroke-dasharray:4 3}
.spark .cross{stroke:var(--ink)}
.note{color:var(--soft)}
#tip{position:fixed;z-index:1;max-width:calc(100vw - 16px);background:var(--ink);color:var(--page);border-radius:6px;padding:4px 8px;font-size:12px;pointer-events:none}
.only-flagged tr[data-flagged=false],.only-flagged .suite:not(:has(tr[data-flagged=true])){display:none}
@media(max-width:800px){
thead{display:none}
table,tbody{display:block}
tbody tr{display:grid;grid-template-columns:1fr 1fr;gap:4px 16px;padding:12px 0;border-top:1px solid var(--line)}
tbody th,tbody td,tbody td:last-child{border:0;padding:0;text-align:left}
tbody th,td.trend{grid-column:1/-1}
td[data-label]{display:flex;justify-content:space-between;gap:8px}
td[data-label]:last-child{grid-column:1/-1;justify-content:flex-start}
td[data-label]::before{content:attr(data-label);color:var(--soft)}
}`;

export const BOARD_SCRIPT = `
const root=document.documentElement,tip=document.getElementById('tip');
document.getElementById('theme').onclick=()=>{
  const dark=root.dataset.theme?root.dataset.theme==='dark':matchMedia('(prefers-color-scheme:dark)').matches;
  root.dataset.theme=dark?'light':'dark';
};
document.getElementById('flagged').onchange=(event)=>document.body.classList.toggle('only-flagged',event.target.checked);
for(const spark of document.querySelectorAll('.spark')){
  const points=JSON.parse(spark.dataset.points),cross=spark.querySelector('.cross');
  let current=points.length-1;
  const show=(index)=>{
    current=Math.max(0,Math.min(points.length-1,index));
    const point=points[current],box=spark.getBoundingClientRect();
    cross.removeAttribute('hidden');cross.setAttribute('x1',point.x);cross.setAttribute('x2',point.x);
    tip.hidden=false;tip.textContent=point.text;
    tip.style.left=Math.max(8,Math.min(innerWidth-tip.offsetWidth-8,box.left+point.x-tip.offsetWidth/2))+'px';
    tip.style.top=(box.top>tip.offsetHeight+4?box.top-tip.offsetHeight-4:box.bottom+4)+'px';
  };
  const hide=()=>{tip.hidden=true;cross.setAttribute('hidden','')};
  const nearest=(event)=>{
    const x=event.clientX-spark.getBoundingClientRect().left;
    show(points.reduce((best,point,index)=>Math.abs(point.x-x)<Math.abs(points[best].x-x)?index:best,0));
  };
  spark.addEventListener('pointermove',nearest);
  spark.addEventListener('pointerdown',nearest);
  spark.addEventListener('pointerleave',hide);
  spark.addEventListener('focus',()=>show(current));
  spark.addEventListener('blur',hide);
  spark.addEventListener('keydown',(event)=>{
    const step={ArrowLeft:-1,ArrowRight:1}[event.key];
    if(step){event.preventDefault();show(current+step)}
  });
}`;
