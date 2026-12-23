// What prove-slot-workbench.mjs reads from the page, and how it finds what it clicks.
import { setTimeout as delay } from 'node:timers/promises';

import { META } from './proof-keyboard.mjs';
import { until } from './sessions-proof-stack.mjs';

export const STATE = `const view=all.find(e=>e.tagName==='SLOT-VIEW');
  const layout=id('workbench-layout');
  const tabs=ids('workbench-tab').map(e=>({kind:e.dataset.kind,ref:e.dataset.ref,active:e.getAttribute('aria-selected')==='true',pane:Number(e.closest('[data-pane]').dataset.pane)}));
  const name=t=>t.kind+(t.ref?':'+t.ref:'');
  const bodies=ids('workbench-body');
  // The text on screen, through the components inside.
  const deep=b=>walk(b).filter(e=>!e.children.length&&!/^(STYLE|SCRIPT)$/.test(e.tagName)&&shown(e)).map(text).filter(Boolean).join(' ');
  const chat=all.find(e=>e.tagName==='NATIVE-SESSION-VIEW'&&shown(e));
  const dock=id('workbench')?.getBoundingClientRect();
  const viewer=bodies.map(b=>b.querySelector('code-viewer')).find(Boolean);
  return {slot:view?.slotId??'',run:view?._linkedRun?.id??'',live:Boolean(view?._isLive),
    position:layout?.dataset.position??'',tabs:tabs.map(name).join(' '),
    pane0:tabs.filter(t=>t.pane===0).map(t=>name(t)+(t.active?'*':'')).join(' '),
    pane1:tabs.filter(t=>t.pane===1).map(t=>name(t)+(t.active?'*':'')).join(' '),
    shows:tabs.filter(t=>t.active).map(name).join(' '),
    bodies:bodies.map(b=>deep(b).slice(0,600)).join('|'),
    caret:viewer?._editor?.getPosition()?.lineNumber??0,
    chat:chat?.session?.id??'',composer:ids('native-message').length===1,
    links:chat?[...chat.shadowRoot.querySelectorAll('a')].length:0,
    terminal:all.some(e=>e.tagName==='TERMINAL-VIEW'&&shown(e)&&!e.nativeWorker),
    gateCard:Boolean(id('slot-gate-card')),badge:text(id('slot-gate-badge')),
    gate:bodies.some(b=>b.querySelector('ready-workspace'))?'ready':bodies.some(b=>b.querySelector('review-workspace'))?'review':'',
    resolved:view?._linkedRun?.decisions?.map(d=>d.resolvedAction??'').join()??'',
    device:all.find(e=>e.tagName==='RESOURCE-GRID'&&shown(e))?.streams?.map(s=>s.resourceId).join()??'',
    readError:view?._workspaceReads?.error??'',
    drawer:Boolean(view?.querySelector('.sv-review-col')&&shown(view.querySelector('.sv-review-col'))),
    heights:bodies.filter(shown).map(b=>Math.round(b.getBoundingClientRect().height)).sort((a,b)=>b-a),
    width:dock?Math.round(dock.width):0,height:dock?Math.round(dock.height):0};`;

export const testid = (name) => `id(${JSON.stringify(name)})`;
export const chatText = (label) =>
  `(all.find(e=>e.tagName==='NATIVE-SESSION-VIEW'&&shown(e))?.shadowRoot&&[...walk(all.find(e=>e.tagName==='NATIVE-SESSION-VIEW'&&shown(e)).shadowRoot)].filter(e=>/^(A|BUTTON|CODE)$/.test(e.tagName)&&e.textContent.trim()===${JSON.stringify(label)}&&shown(e)).at(-1))`;
export const tabButton = (kind, ref = '') =>
  `ids('workbench-tab').find(e=>e.dataset.kind===${JSON.stringify(kind)}&&e.dataset.ref===${JSON.stringify(ref)})`;
export const closeButton = (kind, ref = '') =>
  `${tabButton(kind, ref)}?.parentElement.querySelector('.wb-tab-close')`;
export const inChat = (test) =>
  `[...walk(all.find(e=>e.tagName==='NATIVE-SESSION-VIEW'&&shown(e)).shadowRoot)].filter(e=>shown(e)&&${test}).at(-1)`;
export const changedFile = (name) =>
  inChat(`e.tagName==='BUTTON'&&e.textContent.includes(${JSON.stringify(name)})`);

/** Drags what `find` names. */
export async function drag({ page, drive }, find, dx, dy) {
  const { x, y } = await drive.read(
    `const b=${find}.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2}`,
  );
  const send = (type, px, py, extra = {}) =>
    page.session.call('Input.dispatchMouseEvent', { type, x: px, y: py, button: 'left', ...extra });
  await send('mousePressed', x, y, { clickCount: 1 });
  for (const part of [0.3, 0.6, 1])
    await send('mouseMoved', x + dx * part, y + dy * part, { buttons: 1 });
  await send('mouseReleased', x + dx, y + dy, { clickCount: 1 });
}

/** Clicks text in the terminal on screen, once the terminal has made a link of it. */
export async function clickTerminalText({ page, drive }, wanted, modifiers = 0) {
  const find = () =>
    drive.read(`const t=all.find(e=>e.tagName==='TERMINAL-VIEW'&&shown(e))?._terminal;
        if(!t) return null;
        for(let row=0;row<t.rows;row++){
          const column=t.buffer.active.getLine(t.buffer.active.viewportY+row)?.translateToString().indexOf(${JSON.stringify(wanted)})??-1;
          if(column<0) continue;
          const b=t.element.querySelector('.xterm-screen').getBoundingClientRect();
          return {x:b.left+(column+3.5)*b.width/t.cols,cell:b.width/t.cols,y:b.top+(row+.5)*b.height/t.rows};
        }
        return null;`);
  let at;
  const send = (type, extra = {}) =>
    page.session.call('Input.dispatchMouseEvent', { type, ...at, modifiers, ...extra });
  // The terminal can still move, as its toolbar appears once it is connected.
  await until(async () => {
    at = await find();
    if (!at) return false;
    // xterm looks for a link when the pointer enters a cell, so it comes from the one beside it.
    const { cell, ...on } = at;
    at = { ...on, x: on.x + cell };
    await send('mouseMoved');
    at = on;
    await send('mouseMoved');
    await delay(150);
    return drive.read(`return all.some(e=>e.classList.contains('xterm-cursor-pointer'))`);
  }, `${wanted} is a link in the terminal`);
  await send('mousePressed', { button: 'left', clickCount: 1 });
  await send('mouseReleased', { button: 'left', clickCount: 1 });
}

/** Searches in Quick Open, which has a match. */
export async function quickOpen({ drive, keys }, text) {
  await keys.press('p', META);
  await until(() => drive.read(`return Boolean(id('file-quick-open'))`), 'Quick Open');
  await keys.type(text);
  await until(
    () => drive.read(`return Boolean(id('file-quick-open')?.querySelector('.row'))`),
    'a match',
  );
}
