// What prove-slot-workbench.mjs reads from the page, and how it finds what it clicks.
import { setTimeout as delay } from 'node:timers/promises';

import { META } from './proof-keyboard.mjs';
import { until } from './sessions-proof-stack.mjs';

/** What the slot shows: `ide` has its parts, and `null` while there are none. */
const IDE = `(()=>{const ide=id('slot-ide');if(!ide)return null;
  const box=e=>{const b=e?.getBoundingClientRect();return b&&b.width?{width:Math.round(b.width),height:Math.round(b.height),left:Math.round(b.left),top:Math.round(b.top),right:Math.round(b.right)}:null;};
  const chat=id('slot-chat')&&shown(id('slot-chat')),dock=ide.querySelector('.sv-ide-main').dataset.dock;
  // Docked below, the chat and the tabs over it are the panel.
  const panelBox=()=>{const p=box(id('slot-panel')),c=dock==='bottom'&&chat&&box(id('slot-chat'));return p&&c?{...p,height:c.top+c.height-p.top}:p;};
  const tool=n=>[...(id(n)?.querySelectorAll('.sv-ide-body')??[])].find(shown)?.dataset.tool??'';
  const panes=ids('slot-editor-pane').map(pane=>{
    const tabs=[...pane.querySelector('tab-bar').shadowRoot.querySelectorAll('[role=tab]')];
    const viewer=walk(pane).find(e=>e.tagName==='CODE-VIEWER');
    return {tabs:tabs.map(t=>(t.querySelector('.diff-indicator')?'diff:':'')+t.dataset.path+(t.classList.contains('preview')?'?':'')+(t.classList.contains('active')?'*':'')).join(' '),
      caret:viewer?._editor?.getPosition()?.lineNumber??0,
      text:walk(pane).filter(e=>!e.children.length&&!e.shadowRoot&&!/^(STYLE|SCRIPT)$/.test(e.tagName)&&shown(e)).map(text).filter(Boolean).join(' ').slice(0,900),
      width:Math.round(pane.getBoundingClientRect().width)};});
  const gate=all.find(e=>/^(READY|REVIEW)-WORKSPACE$/.test(e.tagName)&&shown(e));
  return {area:ide.dataset.area,fit:ide.classList.contains('narrow')?'one':ide.classList.contains('tight')?'pair':'all',
    sidebar:tool('slot-sidebar'),panel:tool('slot-panel')||(chat?'session':''),chat,
    dock,panes,editors:panes.map(p=>p.tabs).join(' | '),
    panelTabs:[...(id('slot-panel')?.querySelectorAll('[role=tab]')??[])].map(t=>t.dataset.testid.slice(11)).join(' '),
    streams:all.find(e=>e.tagName==='RESOURCE-GRID'&&shown(e))?.streams?.map(s=>s.resourceId).join()??(id('slot-streams')?'open':''),
    gate:gate?gate.tagName.slice(0,-10).toLowerCase():'',
    changes:text(id('slot-activity-changes')),
    box:{sidebar:box(id('slot-sidebar')),editor:box(id('slot-editor')),streams:box(id('slot-streams')),panel:panelBox(),chat:box(id('slot-chat')),activity:box(id('slot-activity-bar')),rail:box(ide.querySelector('.sv-rail'))}};})()`;

export const STATE = `const view=all.find(e=>e.tagName==='SLOT-VIEW');
  const chat=all.find(e=>e.tagName==='NATIVE-SESSION-VIEW'&&shown(e));
  return {slot:view?.slotId??'',run:view?._linkedRun?.id??'',live:Boolean(view?._isLive),
    chat:chat?.session?.id??'',composer:ids('native-message').length===1,
    chatText:chat?text(chat).slice(-600):'',
    links:chat?[...chat.shadowRoot.querySelectorAll('a')].length:0,
    filesButton:ids('native-workspace-toggle').length,nested:all.filter(e=>e.tagName==='NATIVE-WORKSPACE').length,
    terminal:all.some(e=>e.tagName==='TERMINAL-VIEW'&&shown(e)&&!e.nativeWorker),
    gateCard:Boolean(id('slot-gate-card')),badge:text(id('slot-gate-badge')),
    ide:${IDE}};`;

export const testid = (name) => `id(${JSON.stringify(name)})`;
export const chatText = (label) =>
  `(all.find(e=>e.tagName==='NATIVE-SESSION-VIEW'&&shown(e))?.shadowRoot&&[...walk(all.find(e=>e.tagName==='NATIVE-SESSION-VIEW'&&shown(e)).shadowRoot)].filter(e=>/^(A|BUTTON|CODE)$/.test(e.tagName)&&e.textContent.trim()===${JSON.stringify(label)}&&shown(e)).at(-1))`;
/** The last element on screen with this text, in the sidebar. */
export const inSidebar = (label) =>
  `[...walk(id('slot-sidebar'))].filter(e=>shown(e)&&!e.children.length&&e.textContent.trim()===${JSON.stringify(label)}).at(-1)`;
/** An open tab of the editor, by its path or key. */
export const editorTab = (path, part = '') =>
  `ids('workspace-open-tab').find(e=>e.dataset.path===${JSON.stringify(path)})${part}`;
export const activity = (tool) => testid(`slot-activity-${tool}`);
export const panelTab = (tool) => testid(`slot-panel-${tool}`);
export const dockButton = (dock) => testid(`slot-panel-dock-${dock}`);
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
