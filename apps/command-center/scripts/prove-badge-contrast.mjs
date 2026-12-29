// The runner, flow and eval badges on Runs read at 4.5:1 or more, in dark and in light, end to end:
// a private gateway and the colors the browser computed.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-badge-contrast.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';

import { FLOW_LABELS, RUNNER_COLORS } from '@farmslot/theme';

import { log, open, resize, runProof } from './lib/sessions-proof-stack.mjs';

// `solid` says the fill is the badge's own, so no row, selection or theme behind it matters.
const STATE = `const parse=c=>{const n=(c.match(/-?[\\d.]+(e-?\\d+)?/g)??[]).map(Number);
    const rgb=c.startsWith('color(')?n.slice(0,3).map(v=>v*255):n.slice(0,3);return {rgb,a:n[3]??1};};
  const light=c=>{const [r,g,b]=c.map(v=>{v/=255;return v<=.03928?v/12.92:((v+.055)/1.055)**2.4;});return .2126*r+.7152*g+.0722*b;};
  const over=(top,under)=>top.rgb.map((v,i)=>v*top.a+under[i]*(1-top.a));
  const measure=(e,badge)=>{const layers=[];let faded=false,solid=false;
    for(let n=e,inside=true;n;n=n.parentElement??n.getRootNode().host){const s=getComputedStyle(n);
      faded||=s.opacity!=='1';const fill=parse(s.backgroundColor);if(fill.a>0)layers.push(fill);
      if(fill.a===1){solid=inside;break;}if(n===badge)inside=false;}
    const under=layers.reverse().reduce((c,l)=>over(l,c),[255,255,255]);
    const [a,b]=[light(over(parse(getComputedStyle(e).color),under)),light(under)].sort((x,y)=>y-x);
    return {label:text(e),ratio:Math.round((a+.05)/(b+.05)*100)/100,faded,solid};};
  const runners=all.filter(e=>e.tagName==='RUNNER-MODEL-BADGE'&&shown(e)).flatMap(e=>[...e.shadowRoot.querySelectorAll('.runner,.model,.effort')].map(part=>measure(part,part.closest('.badge'))));
  const pills=all.filter(e=>e.matches('.flow-badge,.eval-run-badge')&&shown(e)).map(e=>measure(e,e));
  const counts=ids('sidebar-running').map(e=>({...measure(e,e.parentElement),color:getComputedStyle(e).color}));
  return {badges:[...runners,...pills],counts};`;

const WANTED = [
  ...Object.keys(RUNNER_COLORS),
  // The fixture has no farm profile, which a QA run needs.
  ...Object.values(FLOW_LABELS).filter((label) => label !== 'QA'),
  ...['EVAL · DEV', 'EVAL · BUG', 'BLIND', 'baseline'],
];

async function prove({ page, drive }) {
  await resize(page, 1440, 900, false);
  await open({ page }, '#runs');
  await drive.click(
    `all.filter(e=>shown(e)&&e.tagName==='BUTTON'&&/^All( \\(|$)/.test(e.textContent.trim()))[0]`,
  );
  const result = {};
  for (const theme of ['dark', 'light']) {
    await page.session.call('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: theme }],
    });
    await page.evaluate(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`);
    const { badges, counts } = await drive.reach(
      (s) =>
        s.counts.length === 1 &&
        WANTED.every((label) => s.badges.some((badge) => badge.label === label)),
      `every badge in ${theme}`,
    );
    await drive.shot(`badges-${theme}`);
    result[theme] = Object.fromEntries(badges.map(({ label, ratio }) => [label, ratio]));
    log(theme, JSON.stringify(result[theme]));
    log(theme, `sidebar running count ${JSON.stringify(counts[0])}`);
    // White on the accent is 4.47:1; the dark card color it replaced was 3.8:1.
    const [{ ratio, color, solid }] = counts;
    assert.ok(color === 'rgb(255, 255, 255)' && solid && ratio >= 4.4, `running count in ${theme}`);
    const poor = badges.filter(({ ratio, faded, solid }) => ratio < 4.5 || faded || !solid);
    assert.deepEqual(poor, [], `every badge reads at 4.5:1 over its own fill in ${theme}`);
  }
  return result;
}

await runProof('apps/command-center/scripts/badge-contrast-proof-fixture.mts', STATE, prove);
