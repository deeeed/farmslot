// What the drop review proofs read from the page: the review UI around a drop, and its static copy.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

import { CdpSession } from '../../../../packages/recipe-runner/src/runtime/cdp.ts';

import { cdpPort, until } from './sessions-proof-stack.mjs';

export const STATE = `const host=all.find(e=>(e.tagName==='CLIPBOARD-PANEL'||e.tagName==='WORKSPACE-DROP-PREVIEW')&&shown(e));
  const r=host?.shadowRoot;const q=s=>r?.querySelector(s);const qa=s=>[...(r?.querySelectorAll(s)??[])];
  const review=q('[data-testid=dn-review-frame]');
  return {host:host?.tagName??'',live:q('iframe:not([data-review])')?.getAttribute('sandbox')??'',
    mode:q('[data-testid=dn-layer]')?.dataset.mode??'',
    layerEvents:q('[data-testid=dn-layer]')?getComputedStyle(q('[data-testid=dn-layer]')).pointerEvents:'',
    review:review?{sandbox:review.getAttribute('sandbox'),width:Math.round(review.getBoundingClientRect().width)}:null,
    label:text(q('[data-testid=dn-review-label]')),reviewError:text(q('[data-testid=dn-review-error]')),
    checks:text(q('[data-testid=dn-layout-checks]')),checker:Boolean(q('[data-testid=dn-checker-frame]')),
    findings:qa('[data-testid=dn-finding]').map(e=>({status:e.dataset.status,rule:e.dataset.rule,width:e.dataset.width,
      unverified:'unverified' in e.dataset,text:text(e)})),
    reviewNotice:text(q('[data-testid=dn-review-notice]')),composer:text(q('[data-testid=dn-composer-box]')),
    intent:q('[data-testid^=dn-intent-][aria-pressed=true]')?.textContent.trim()??'',notes:qa('[data-testid=dn-note]').map(e=>text(e)),
    reattach:Boolean(q('[data-testid=dn-note-reattach]')),
    notice:text(q('[data-testid=dn-notice]')),error:text(q('[data-testid=dn-error]')),
    target:q('[data-testid=dn-target]')?.selectedOptions[0]?.textContent.trim()??'',
    send:text(q('[data-testid=dn-send]')),
    offscreen:qa('.dn-tray button,.dn-review-bar button,.preview-bar .btn').filter(e=>shown(e)&&e.getBoundingClientRect().right>innerWidth+1).map(e=>text(e))};`;

/** A session inside the shown static copy, which is a process of its own. */
export async function reviewFrame(drive) {
  const src = await drive.read(
    `return ids('dn-review-frame')[0]?.src??all.find(e=>e.dataset?.testid==='dn-review-frame')?.src`,
  );
  const target = await until(async () => {
    const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    return targets.find((entry) => entry.type === 'iframe' && entry.url === src);
  }, 'static copy target');
  const session = await CdpSession.connect(target.webSocketDebuggerUrl);
  const errors = [];
  session.on('Log.entryAdded', ({ entry }) => {
    // The live preview can share this process. Its policy, which must not change here, lists IPv6
    // hosts that Chrome does not support and logs.
    if (entry.level === 'error' && !/\/content\?/.test(entry.url ?? ''))
      errors.push(`${entry.text} ${entry.url ?? ''}`);
  });
  // Also replays what was logged while the copy loaded.
  await session.call('Log.enable');
  const read = async (expression) => {
    const { result, exceptionDetails } = await session.call('Runtime.evaluate', {
      expression,
      returnByValue: true,
    });
    assert.equal(exceptionDetails, undefined, expression);
    return result.value;
  };
  /** Page coordinates of a point in the copy's element, once the tray around it holds still. */
  const point = async (...args) => {
    let last = await measure(...args);
    return until(async () => {
      await delay(200);
      const next = await measure(...args);
      const still = next.x === last.x && next.y === last.y;
      last = next;
      return still && next;
    }, args[0]);
  };
  const measure = async (selector, fx, fy = 0.5) => {
    const at = await read(
      `(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const b=e.getBoundingClientRect();return {x:b.left+b.width*${fx},y:b.top+b.height*${fy}}})()`,
    );
    const frame = await drive.read(
      `const b=id('dn-review-frame').getBoundingClientRect();return {x:b.left,y:b.top};`,
    );
    return { x: Math.round(frame.x + at.x), y: Math.round(frame.y + at.y) };
  };
  const close = () => {
    session.close();
    assert.deepEqual(errors, [], 'no errors inside the static copy');
  };
  return { read, point, src, close };
}
