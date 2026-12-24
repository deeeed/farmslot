// The previewed drop of a page under proof: what the page shows of it, and a session inside it.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

import { CdpSession } from '../../../../packages/recipe-runner/src/runtime/cdp.ts';

import { cdpPort, until } from './sessions-proof-stack.mjs';

export const STATE = `const host=all.find(e=>/^(CLIPBOARD-PANEL|WORKSPACE-DROP-PREVIEW)$/.test(e.tagName)&&shown(e));
  const r=host?.shadowRoot;const f=r?.querySelector('iframe.frame');
  return {host:host?.tagName??'',title:text(r?.querySelector('.preview-title')),src:f?.src??'',
    sandbox:f?.getAttribute('sandbox')??'',left:Boolean(id('drop-frame-left')),back:Boolean(id('drops-back')),
    path:location.pathname};`;

/** The pages and frames of the browser, or the Electron app, on a debugging port. */
export const targets = async (port) => (await fetch(`http://127.0.0.1:${port}/json/list`)).json();

/** A session inside the previewed drop, which is a process of its own. */
export async function dropFrame(drive, errors, port = cdpPort) {
  const { src } = await drive.reach((s) => s.src, 'drop frame');
  const target = await until(
    async () => (await targets(port)).find((entry) => entry.type === 'iframe' && entry.url === src),
    'drop frame target',
  );
  const session = await CdpSession.connect(target.webSocketDebuggerUrl);
  session.on('Log.entryAdded', ({ entry }) => {
    // The drop's policy lists IPv6 hosts, which Chrome does not support and logs on every load.
    if (entry.level === 'error' && !/frame-ancestors.*\[::1\]/.test(entry.text))
      errors.push(`frame: ${entry.text}`);
  });
  session.on('Runtime.exceptionThrown', ({ exceptionDetails }) =>
    errors.push(`frame: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`),
  );
  await session.call('Log.enable');
  await session.call('Runtime.enable');
  const read = async (expression) => {
    const { result, exceptionDetails } = await session.call('Runtime.evaluate', {
      expression,
      returnByValue: true,
    });
    assert.equal(exceptionDetails, undefined, expression);
    return result.value;
  };
  await until(() => read(`document.readyState==='complete'`), 'drop loaded');
  const measure = async (id) => {
    const at = await read(
      `(()=>{const e=document.getElementById('${id}');e.scrollIntoView({block:'nearest'});const b=e.getBoundingClientRect();return {x:b.left+30,y:b.top+b.height/2}})()`,
    );
    const frame = await drive.read(
      `const h=all.find(e=>e.shadowRoot?.querySelector('iframe.frame')&&shown(e));
       const b=h.shadowRoot.querySelector('iframe.frame').getBoundingClientRect();return {x:b.left,y:b.top};`,
    );
    return { x: Math.round(frame.x + at.x), y: Math.round(frame.y + at.y) };
  };
  /** Where the link is, once the page around the frame holds still. */
  const point = async (id) => {
    let last = await measure(id);
    return until(async () => {
      await delay(150);
      const next = await measure(id);
      const still = next.x === last.x && next.y === last.y;
      last = next;
      return still && next;
    }, `${id} holds still`);
  };
  /** A real click on it, once the browser sends the pointer to this frame: a new one gets none yet. */
  const tap = async (keys, id) => {
    const at = await point(id);
    await until(async () => {
      await keys.mouse('mouseMoved', at);
      return read(`document.getElementById('${id}').matches(':hover')`);
    }, `pointer over ${id}`);
    await keys.tap(at);
  };
  return { read, tap, close: () => session.close() };
}
