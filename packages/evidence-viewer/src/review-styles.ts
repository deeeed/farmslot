/** The published review page's whole stylesheet. Tabs are radios, disclosure is `<details>`. */
export const REVIEW_PAGE_STYLES = `
:root{color-scheme:light;--bg:#f6f5f1;--card:#fff;--ink:#1d1f23;--muted:#5d6470;--line:#dedbd2;--ok:#1f7a4d;--ok-bg:#e3f3ea;--bad:#b4282d;--bad-bg:#fbe7e6;--warn:#8a5a00;--warn-bg:#fdf1d6;--code:#f1efe8;--dark:#16181d;--mono:ui-monospace,"SF Mono",Menlo,Consolas,monospace}
*{box-sizing:border-box}
html,body{margin:0;padding:0}
body{font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,Roboto,sans-serif;background:var(--bg);color:var(--ink);overflow-wrap:anywhere}
code,pre{font-family:var(--mono);font-size:12.5px}
h1{font-size:22px;line-height:1.25;margin:0}
.wrap{max-width:1120px;margin:0 auto;padding:0 20px}
.top{background:var(--dark);color:#e9e7e1;padding:18px 0 0}
.top .wrap{display:grid;gap:10px;padding-bottom:14px}
.crumbs,.meta{font-size:13px;color:#c4c8cf}
.crumbs b{color:#e9e7e1}
.meta{display:flex;flex-wrap:wrap;gap:6px 14px}
.meta code{background:#262a31;color:#e9e7e1;padding:1px 6px;border-radius:4px}
.ro{border:1px solid #666d79;border-radius:99px;padding:0 8px;font-size:12px}
.scorebar{display:flex;flex-wrap:wrap;gap:8px}
.badge{display:inline-block;padding:1px 8px;border-radius:5px;font-size:12px;font-weight:700;white-space:nowrap}
.badge.ok{background:var(--ok-bg);color:var(--ok)}
.badge.bad{background:var(--bad-bg);color:var(--bad)}
.badge.warn{background:var(--warn-bg);color:var(--warn)}
.badge.muted{background:var(--code);color:var(--muted)}
.scorebar .badge{border-radius:99px;font-size:13px;padding:3px 10px}
.tab-input{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip-path:inset(50%)}
.tabs{background:var(--dark)}
.tabs .wrap{display:flex;flex-wrap:wrap;gap:2px}
.tabs label{cursor:pointer;padding:10px 14px;color:#a6abb5;font-size:14px;font-weight:600;border-bottom:3px solid transparent}
.tabs label:hover{color:#fff}
#tab-evidence:checked~.tabs [for=tab-evidence],#tab-story:checked~.tabs [for=tab-story],#tab-eval:checked~.tabs [for=tab-eval],#tab-comment:checked~.tabs [for=tab-comment]{color:#fff;border-bottom-color:#7f9bff}
#tab-evidence:focus-visible~.tabs [for=tab-evidence],#tab-story:focus-visible~.tabs [for=tab-story],#tab-eval:focus-visible~.tabs [for=tab-eval],#tab-comment:focus-visible~.tabs [for=tab-comment]{outline:2px solid #7f9bff;outline-offset:-2px}
.panel{display:none;padding:22px 0 40px}
#tab-evidence:checked~main .p-evidence,#tab-story:checked~main .p-story,#tab-eval:checked~main .p-eval,#tab-comment:checked~main .p-comment{display:block}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px}
.ask{margin-bottom:18px}
.ask p{margin:0;white-space:pre-wrap}
.label{font-size:13px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:0 0 6px;font-weight:700}
.note{font-size:13px;color:var(--muted)}
.ac{margin-bottom:14px;padding:0;overflow:hidden}
.ac-head{display:grid;grid-template-columns:minmax(0,auto) minmax(0,1fr) auto;gap:10px 12px;align-items:start;padding:14px 16px;border-left:5px solid var(--line)}
.ac.ok .ac-head{border-left-color:var(--ok)}
.ac.bad .ac-head{border-left-color:var(--bad)}
.ac.warn .ac-head{border-left-color:#d79b16}
.ac h2{font:700 13px var(--mono);margin:0;padding-top:2px}
.ac-text{font-weight:600}
.ac-right{display:grid;justify-items:end;gap:4px;text-align:right}
.case{border-top:1px solid var(--line)}
.case>summary{cursor:pointer;padding:10px 16px;font-size:14px}
.case>summary>*{margin-right:6px}
.case-label{font-weight:600}
.case-body{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);gap:16px;padding:4px 16px 16px}
.case-body.text-only{grid-template-columns:minmax(0,1fr)}
video{width:100%;max-height:70vh;border-radius:8px;background:#0f1115;display:block}
.stills{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
.stills:first-child{margin-top:0}
.still{width:160px;max-width:100%}
.still[open]{width:100%}
.still summary{cursor:zoom-in;list-style:none}
.still summary::-webkit-details-marker{display:none}
.still[open] summary{cursor:zoom-out}
.still img{width:100%;height:auto;display:block;border:1px solid var(--line);border-radius:6px;background:#fff}
.exp{list-style:none;margin:0;padding:0;font-size:13px}
.exp li{display:grid;grid-template-columns:auto minmax(0,1fr);gap:8px;padding:6px 0;border-bottom:1px dashed var(--line);align-items:start}
.exp li:last-child{border-bottom:0}
.trace{color:var(--muted);font:11px var(--mono)}
.why{margin:10px 0 0;padding:10px 12px;border-radius:6px;font-size:13px;background:var(--code)}
.story{list-style:none;margin:0;padding:0;border:1px solid var(--line);border-radius:10px;overflow:hidden;background:#fff}
.story li{display:grid;grid-template-columns:70px 52px minmax(0,1fr) minmax(0,auto);gap:10px;align-items:start;padding:10px 14px;border-bottom:1px solid var(--line)}
.story li:last-child{border-bottom:0}
.at{font:12px var(--mono);color:var(--muted);padding-top:3px}
.intent{font-weight:600}
.proves{font:11px var(--mono);color:#2f4fd8;padding-top:4px}
pre{margin:0;background:var(--dark);color:#e4e6ea;border-radius:8px;padding:14px;overflow:auto;max-height:70vh;max-width:100%;line-height:1.45}
.scroll{overflow-x:auto;max-width:100%}
table{border-collapse:collapse;width:100%;font-size:13.5px}
th,td{border:1px solid #d0d7de;padding:6px 10px;text-align:left;vertical-align:top;overflow-wrap:break-word}
th{background:#f6f8fa}
td:nth-child(2){min-width:110px}
.gif{display:block;max-width:100%;margin:14px 0;border:1px solid #d0d7de}
.cta{display:inline-block;cursor:pointer;background:#1f883d;color:#fff;font-weight:600;padding:7px 16px;border-radius:6px;margin-top:14px}
footer{padding:18px 0 30px;color:var(--muted);font-size:12px;border-top:1px solid var(--line)}
@media (max-width:760px){
.wrap{padding:0 14px}h1{font-size:18px}
.top .wrap{padding-bottom:14px}
.tabs .wrap{display:grid;grid-template-columns:1fr 1fr;gap:0}
.tabs label{text-align:center;padding:9px 6px;font-size:13px}
.ac-head{grid-template-columns:minmax(0,1fr)}
.ac-right{justify-items:start;text-align:left}
.case-body{grid-template-columns:minmax(0,1fr)}
.story li{grid-template-columns:auto minmax(0,1fr);gap:4px 10px}
.story .body,.story .proves{grid-column:1/-1}
}
`;
